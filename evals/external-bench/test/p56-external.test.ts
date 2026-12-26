/**
 * Tests for Wave 56 §3.3 external protocol helpers:
 * pinned NFCorpus/SciFact/LongMemEval contracts, cache layout + SHA-256 input
 * manifests, paired per-query export roundtrip/comparator, and real arm
 * runtime identity verification (including silent CPU fallback and distinct
 * reader/judge checks).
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

import { canonicalJson, sha256Hex } from "../../credibility/src/manifest.ts";
import {
  ARM_IDENTITY_ROLES,
  ARM_RUNTIME_IDENTITY_SCHEMA,
  EXTERNAL_INPUT_MANIFEST_SCHEMA,
  EXTERNAL_PER_QUERY_SCHEMA,
  EXTERNAL_PROTOCOL_SCHEMA,
  ExternalProtocolError,
  P56_SUITE_CONTRACTS,
  P56_SUPPORTED_SUITE_IDS,
  comparePerQueryExports,
  computeInputManifest,
  createPerQueryExport,
  describeExternalProtocol,
  expectedCacheFilePaths,
  getP56SuiteContract,
  parsePerQueryExport,
  sealInputManifest,
  validateSuiteCacheLayout,
  verifyArmRuntimeIdentity,
  verifyInputManifest,
  type ExternalPerQueryExport,
  type P56ExternalSuiteId,
} from "../src/p56-protocol.ts";

const cleanups: Array<() => void> = [];
afterAll(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

const TMP_ROOT = existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir();

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(TMP_ROOT, prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeOfficialBeirCache(
  cacheDir: string,
  datasetId: string,
  nDocs: number,
  nQueries: number,
): void {
  const dir = join(cacheDir, datasetId);
  mkdirSync(join(dir, "qrels"), { recursive: true });
  const corpusLines: string[] = [];
  for (let index = 1; index <= nDocs; index += 1) {
    corpusLines.push(
      JSON.stringify({
        _id: `doc-${index}`,
        title: `Document ${index}`,
        text: `Synthetic official-count document body ${index}.`,
      }),
    );
  }
  const queryLines: string[] = [];
  const qrelLines = ["query-id\tcorpus-id\tscore"];
  for (let index = 1; index <= nQueries; index += 1) {
    queryLines.push(
      JSON.stringify({
        _id: `query-${index}`,
        text: `Synthetic query ${index}`,
      }),
    );
    qrelLines.push(`query-${index}\tdoc-${index}\t1`);
  }
  writeFileSync(join(dir, "corpus.jsonl"), `${corpusLines.join("\n")}\n`, "utf8");
  writeFileSync(join(dir, "queries.jsonl"), `${queryLines.join("\n")}\n`, "utf8");
  writeFileSync(join(dir, "qrels", "test.tsv"), `${qrelLines.join("\n")}\n`, "utf8");
}

function writeOfficialLongMemEvalCache(cacheDir: string): void {
  const rows: Record<string, unknown>[] = [];
  for (let index = 1; index <= 470; index += 1) {
    rows.push({
      question_id: `lme-q${index}`,
      question_type: "single-session-user",
      question: `Synthetic question ${index}?`,
      answer: `answer ${index}`,
      question_date: "2024/01/01 (Mon) 10:00",
      haystack_session_ids: [`s${index}`],
      haystack_dates: ["2024/01/01 (Mon) 09:00"],
      haystack_sessions: [[{ role: "user", content: `fact ${index}` }]],
      answer_session_ids: [`s${index}`],
    });
  }
  for (let index = 1; index <= 30; index += 1) {
    rows.push({
      question_id: `lme-abs${index}_abs`,
      question_type: "single-session-user",
      question: `Synthetic unanswerable question ${index}?`,
      answer: "Not mentioned",
      question_date: "2024/01/01 (Mon) 10:00",
      haystack_session_ids: [`s-abs${index}`],
      haystack_dates: ["2024/01/01 (Mon) 09:00"],
      haystack_sessions: [[{ role: "user", content: `unrelated fact ${index}` }]],
      answer_session_ids: [],
    });
  }
  writeFileSync(
    join(cacheDir, "longmemeval_s_cleaned.json"),
    JSON.stringify(rows),
    "utf8",
  );
}

function parseErrorCode(error: unknown): string | null {
  return error instanceof ExternalProtocolError ? error.code : null;
}

/* ------------------------------------------------------ suite contracts */

describe("pinned external suite contracts", () => {
  test("NFCorpus, SciFact and LongMemEval-S pin official counts and layouts", () => {
    expect([...P56_SUPPORTED_SUITE_IDS]).toEqual([
      "beir_nfcorpus_full",
      "beir_scifact_full",
      "longmemeval_s_full",
    ]);
    expect(getP56SuiteContract("beir_nfcorpus_full")).toMatchObject({
      adapter: "beir",
      datasetId: "nfcorpus",
      cacheEntry: "nfcorpus",
      cacheKind: "directory",
      split: "test",
      expectedCounts: { documents: 3_633, queries: 323 },
      zipMd5: "a89dba18a62ef92f7d323ec890a0d38d",
      primaryMetric: "ndcg_cut_10",
      baselineArm: "bm25",
      primaryArm: "cortex_tier_a",
    });
    expect(getP56SuiteContract("beir_scifact_full")).toMatchObject({
      adapter: "beir",
      datasetId: "scifact",
      cacheEntry: "scifact",
      expectedCounts: { documents: 5_183, queries: 300 },
      zipMd5: "5f7d1de60b170fc8027bb7898e2efca1",
    });
    expect(getP56SuiteContract("longmemeval_s_full")).toMatchObject({
      adapter: "longmemeval",
      cacheEntry: "longmemeval_s_cleaned.json",
      cacheKind: "file",
      expectedCounts: {
        documents: null,
        queries: 500,
        answerableQueries: 470,
        abstentionQueries: 30,
      },
      requiresReader: true,
      requiresJudge: true,
    });
    for (const suiteId of P56_SUPPORTED_SUITE_IDS) {
      const contract = P56_SUITE_CONTRACTS[suiteId];
      expect(contract.origin).toBe("external");
      expect(expectedCacheFilePaths(contract).length).toBeGreaterThan(0);
      expect(contract.requiredCacheFiles.length).toBeGreaterThan(0);
    }
    expect(expectedCacheFilePaths(P56_SUITE_CONTRACTS.beir_nfcorpus_full)).toEqual([
      "nfcorpus/corpus.jsonl",
      "nfcorpus/qrels/test.tsv",
      "nfcorpus/queries.jsonl",
    ]);
    expect(() => getP56SuiteContract("not_a_suite")).toThrow(/unsupported external protocol suite/u);
    const described = describeExternalProtocol();
    expect(described.schema).toBe(EXTERNAL_PROTOCOL_SCHEMA);
    expect(JSON.stringify(described)).toContain("beir_nfcorpus_full");
    expect(canonicalJson(described)).toBe(canonicalJson(describeExternalProtocol()));
  });
});

/* -------------------------------------------------- cache layout + manifests */

describe("cache layout validator and SHA-256 input manifest checker", () => {
  test("valid official-count NFCorpus/SciFact/LongMemEval caches produce verifiable manifests", () => {
    const root = tempDir("cortex-p56-manifests-");
    const cacheDir = join(root, "cache");
    mkdirSync(cacheDir, { recursive: true });
    writeOfficialBeirCache(cacheDir, "nfcorpus", 3_633, 323);
    writeOfficialBeirCache(cacheDir, "scifact", 5_183, 300);
    writeOfficialLongMemEvalCache(cacheDir);

    for (const suiteId of P56_SUPPORTED_SUITE_IDS) {
      const layout = validateSuiteCacheLayout(suiteId, cacheDir);
      expect(layout.ok).toBe(true);
      expect(layout.errors).toEqual([]);
      const manifest = computeInputManifest(suiteId, cacheDir);
      expect(manifest.schema).toBe(EXTERNAL_INPUT_MANIFEST_SCHEMA);
      expect(manifest.suiteId).toBe(suiteId);
      expect(manifest.origin).toBe("external");
      expect(manifest.fixture).toBe(false);
      expect(manifest.manifestSha256).toMatch(/^[0-9a-f]{64}$/u);
      expect(manifest.files.map((file) => file.path)).toEqual(
        expectedCacheFilePaths(P56_SUITE_CONTRACTS[suiteId]),
      );
      const verified = verifyInputManifest(manifest, { suiteId, cacheDir });
      expect(verified.ok).toBe(true);
      expect(verified.errors).toEqual([]);
      expect(verified.canonicalEligible).toBe(true);
      // Pure manifest verification without filesystem access also passes.
      expect(verifyInputManifest(manifest).ok).toBe(true);
    }
    const nfManifest = computeInputManifest("beir_nfcorpus_full", cacheDir);
    expect(nfManifest.counts.documents).toBe(3_633);
    expect(nfManifest.counts.queries).toBe(323);
    const sciManifest = computeInputManifest("beir_scifact_full", cacheDir);
    expect(sciManifest.counts.documents).toBe(5_183);
    expect(sciManifest.counts.queries).toBe(300);
    const lmeManifest = computeInputManifest("longmemeval_s_full", cacheDir);
    expect(lmeManifest.counts).toMatchObject({
      documents: null,
      queries: 500,
      answerableQueries: 470,
      abstentionQueries: 30,
    });
  });

  test("missing rows, missing files, tampered bytes and fixture origin are rejected", () => {
    const root = tempDir("cortex-p56-missing-");
    const cacheDir = join(root, "cache");
    mkdirSync(cacheDir, { recursive: true });
    // Incomplete NFCorpus cache: 2 documents / 2 queries instead of 3,633 / 323.
    writeOfficialBeirCache(cacheDir, "nfcorpus", 2, 2);
    const layout = validateSuiteCacheLayout("beir_nfcorpus_full", cacheDir);
    expect(layout.ok).toBe(false);
    expect(layout.errors.join("\n")).toContain("count_mismatch:documents: expected 3633, got 2");
    expect(layout.errors.join("\n")).toContain("count_mismatch:queries: expected 323, got 2");
    // Structural validation without official counts still works.
    expect(
      validateSuiteCacheLayout("beir_nfcorpus_full", cacheDir, {
        requireOfficialCounts: false,
      }).ok,
    ).toBe(true);
    let thrown: unknown;
    try {
      computeInputManifest("beir_nfcorpus_full", cacheDir);
    } catch (error) {
      thrown = error;
    }
    expect(parseErrorCode(thrown)).toBe("cache_layout_invalid");
    expect(String(thrown)).toContain("count_mismatch:queries");

    // Manifest with dropped rows / required file is rejected.
    const fullCache = join(root, "full-cache");
    mkdirSync(fullCache, { recursive: true });
    writeOfficialBeirCache(fullCache, "nfcorpus", 3_633, 323);
    const sealed = computeInputManifest("beir_nfcorpus_full", fullCache);
    expect(verifyInputManifest(sealed, { cacheDir: fullCache }).ok).toBe(true);
    const wrongCount = verifyInputManifest({
      ...sealed,
      counts: { ...sealed.counts, queries: 322 },
    });
    expect(wrongCount.ok).toBe(false);
    expect(wrongCount.errors.join("\n")).toContain("count_mismatch:queries");
    const missingFile = verifyInputManifest({
      ...sealed,
      files: sealed.files.filter(
        (file) => file.path !== "nfcorpus/qrels/test.tsv",
      ),
    });
    expect(missingFile.ok).toBe(false);
    expect(missingFile.errors.join("\n")).toContain(
      "missing_required_file:nfcorpus/qrels/test.tsv",
    );
    const promoted = verifyInputManifest({
      ...sealed,
      origin: "cortex_authored",
      fixture: true,
    });
    expect(promoted.ok).toBe(false);
    expect(promoted.errors.join("\n")).toContain("fixture_promotion");

    // Tampering a file after sealing is caught against the cache.
    writeFileSync(
      join(fullCache, "nfcorpus", "corpus.jsonl"),
      `${readFileSync(join(fullCache, "nfcorpus", "corpus.jsonl"), "utf8")}${JSON.stringify({ _id: "doc-3634", title: "Extra", text: "extra row" })}\n`,
      "utf8",
    );
    const tampered = verifyInputManifest(sealed, { cacheDir: fullCache });
    expect(tampered.ok).toBe(false);
    expect(tampered.errors.join("\n")).toContain("cache_layout_invalid");
    expect(tampered.errors.join("\n")).toContain("file_sha256_mismatch:nfcorpus/corpus.jsonl");

    // Seal mismatch itself is caught even without cacheDir.
    const resealedWrongSha = sealInputManifest({
      suiteId: "beir_nfcorpus_full",
      files: sealed.files.map((file, index) =>
        index === 0 ? { ...file, sha256: "0".repeat(64) } : file,
      ),
      counts: sealed.counts,
    });
    const hashMismatch = verifyInputManifest(resealedWrongSha, {
      cacheDir: fullCache,
    });
    expect(hashMismatch.ok).toBe(false);
    expect(hashMismatch.errors.join("\n")).toContain("file_sha256_mismatch");
  });

  test("cache layout rejects malformed or missing rows and wrong LongMemEval variants", () => {
    const root = tempDir("cortex-p56-layout-");
    // Missing required file / entry.
    const emptyCache = join(root, "empty");
    mkdirSync(emptyCache, { recursive: true });
    const missingEntry = validateSuiteCacheLayout("beir_nfcorpus_full", emptyCache);
    expect(missingEntry.ok).toBe(false);
    expect(missingEntry.errors).toContain("missing_cache_entry:nfcorpus");
    const missingBeir = join(root, "missing-beir");
    mkdirSync(join(missingBeir, "nfcorpus"), { recursive: true });
    writeFileSync(join(missingBeir, "nfcorpus", "corpus.jsonl"), "", "utf8");
    const missingFiles = validateSuiteCacheLayout("beir_nfcorpus_full", missingBeir, {
      requireOfficialCounts: false,
    });
    expect(missingFiles.ok).toBe(false);
    expect(missingFiles.errors.join("\n")).toContain("missing_cache_file:nfcorpus/queries.jsonl");
    expect(missingFiles.errors.join("\n")).toContain("missing_cache_file:nfcorpus/qrels/test.tsv");

    // Malformed rows: missing text, duplicate id, qrels unknown doc.
    const badBeir = join(root, "bad-beir");
    mkdirSync(join(badBeir, "nfcorpus", "qrels"), { recursive: true });
    writeFileSync(
      join(badBeir, "nfcorpus", "corpus.jsonl"),
      `${JSON.stringify({ _id: "d1", title: "one", text: "alpha" })}\n${JSON.stringify({ _id: "d1", title: "dup", text: "beta" })}\n${JSON.stringify({ _id: "d3", title: "no text" })}\nnot-json\n`,
      "utf8",
    );
    writeFileSync(
      join(badBeir, "nfcorpus", "queries.jsonl"),
      `${JSON.stringify({ _id: "q1", text: "alpha" })}\n${JSON.stringify({ _id: "q2", text: "" })}\n`,
      "utf8",
    );
    writeFileSync(
      join(badBeir, "nfcorpus", "qrels", "test.tsv"),
      "query-id\tcorpus-id\tscore\nq1\td3\t1\nq1\tmissing-doc\t1\nmissing-q\td1\t1\n",
      "utf8",
    );
    const badLayout = validateSuiteCacheLayout("beir_nfcorpus_full", badBeir, {
      requireOfficialCounts: false,
    });
    expect(badLayout.ok).toBe(false);
    const badErrors = badLayout.errors.join("\n");
    expect(badErrors).toContain("missing_row_field:nfcorpus/corpus.jsonl:3:text");
    expect(badErrors).toContain("duplicate_row_id:nfcorpus/corpus.jsonl:2:d1");
    expect(badErrors).toContain("invalid_row:nfcorpus/corpus.jsonl:4");
    expect(badErrors).toContain("missing_row_field:nfcorpus/queries.jsonl:2:text");
    expect(badErrors).toContain("qrels_unknown_document");
    expect(badErrors).toContain("qrels_unknown_query");

    // LongMemEval wrong variant + missing question_id/duplicate.
    const lmeDir = join(root, "lme");
    mkdirSync(lmeDir, { recursive: true });
    writeFileSync(
      join(lmeDir, "longmemeval_s_cleaned.json"),
      JSON.stringify({
        variant: "M",
        items: [
          {
            question_id: "q1",
            question_type: "single-session-user",
            question: "Q?",
          },
          {
            question_id: "q1",
            question_type: "single-session-user",
            question: "Q2?",
          },
          { question_type: "single-session-user", question: "No id" },
        ],
      }),
      "utf8",
    );
    const lmeLayout = validateSuiteCacheLayout("longmemeval_s_full", lmeDir, {
      requireOfficialCounts: false,
    });
    expect(lmeLayout.ok).toBe(false);
    const lmeErrors = lmeLayout.errors.join("\n");
    expect(lmeErrors).toContain("wrong_variant:variant=M");
    expect(lmeErrors).toContain("duplicate_row_id");
    expect(lmeErrors).toContain("missing_row_field");
  });
});

/* ------------------------------------------- paired per-query export */

const SPLIT_A = "a".repeat(64);
const SPLIT_B = "b".repeat(64);

function canonicalExport(
  records: Array<{
    armId: string;
    queryId: string;
    score: number;
    secondaryMetrics?: Record<string, number>;
    latencyMs?: number;
    tokensUsed?: number;
  }>,
  splitHash = SPLIT_A,
): ExternalPerQueryExport {
  return createPerQueryExport({
    suiteId: "beir_nfcorpus_full",
    splitHash,
    records: records.map((row) => ({
      armId: row.armId,
      queryId: row.queryId,
      score: row.score,
      secondaryMetrics: row.secondaryMetrics ?? {},
      latencyMs: row.latencyMs ?? 1,
      tokensUsed: row.tokensUsed ?? 0,
    })),
  });
}

function resealRawExport(payload: {
  suiteId: string;
  origin: "external" | "cortex_authored";
  fixture: boolean;
  mock: boolean;
  canonicalEligible: boolean;
  splitHash: string;
  records: unknown[];
}): Record<string, unknown> {
  const base = {
    schema: EXTERNAL_PER_QUERY_SCHEMA,
    suiteId: payload.suiteId,
    origin: payload.origin,
    fixture: payload.fixture,
    mock: payload.mock,
    canonicalEligible: payload.canonicalEligible,
    splitHash: payload.splitHash,
    records: payload.records,
  };
  return {
    ...base,
    exportSha256: sha256Hex(canonicalJson(base)),
  };
}

describe("cortex/external-per-query@1 export and strict comparator", () => {
  test("deterministic roundtrip keeps exact tuple fields and stable digest", () => {
    const created = createPerQueryExport({
      suiteId: "beir_nfcorpus_full",
      splitHash: SPLIT_A,
      records: [
        {
          armId: "cortex_tier_a",
          queryId: "query-2",
          score: 0.5,
          secondaryMetrics: { recall_10: 0.75, mrr_10: 0.5 },
          latencyMs: 12.5,
          tokensUsed: 0,
        },
        {
          armId: "bm25",
          queryId: "query-1",
          score: 0.25,
          secondaryMetrics: { mrr_10: 0.25, recall_10: 1 },
          latencyMs: 3.125,
          tokensUsed: 0,
        },
        {
          armId: "cortex_tier_a",
          queryId: "query-1",
          score: 0.75,
          secondaryMetrics: {},
          latencyMs: 9,
          tokensUsed: 0,
        },
      ],
    });
    expect(created.schema).toBe("cortex/external-per-query@1");
    expect(created.canonicalEligible).toBe(true);
    expect(created.fixture).toBe(false);
    expect(created.mock).toBe(false);
    expect(created.exportSha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(created.records.map((row) => `${row.armId}/${row.queryId}`)).toEqual([
      "bm25/query-1",
      "cortex_tier_a/query-1",
      "cortex_tier_a/query-2",
    ]);
    for (const record of created.records) {
      expect(Object.keys(record)).toEqual([
        "suiteId",
        "armId",
        "queryId",
        "score",
        "secondaryMetrics",
        "latencyMs",
        "tokensUsed",
      ]);
      expect(record.suiteId).toBe("beir_nfcorpus_full");
    }
    expect(Object.keys(created.records[0]?.secondaryMetrics ?? {})).toEqual([
      "mrr_10",
      "recall_10",
    ]);

    const again = createPerQueryExport({
      suiteId: "beir_nfcorpus_full",
      splitHash: SPLIT_A,
      records: [...created.records].reverse(),
    });
    expect(again).toEqual(created);
    expect(JSON.stringify(again)).toBe(JSON.stringify(created));
    const parsed = parsePerQueryExport(JSON.parse(JSON.stringify(created)));
    expect(parsed).toEqual(created);
    expect(JSON.stringify(parsed)).toBe(JSON.stringify(created));

    const fixtureExport = createPerQueryExport({
      suiteId: "fixture.beir_nfcorpus_full",
      fixture: true,
      splitHash: SPLIT_A,
      records: [
        {
          armId: "fixture-arm",
          queryId: "fixture-q1",
          score: 1,
          latencyMs: 0,
          tokensUsed: 0,
        },
      ],
    });
    expect(fixtureExport.origin).toBe("cortex_authored");
    expect(fixtureExport.canonicalEligible).toBe(false);
    expect(parsePerQueryExport(JSON.parse(JSON.stringify(fixtureExport)))).toEqual(
      fixtureExport,
    );
  });

  test("comparator pairs scores, latency and tokens across arms and rejects malformed pairs", () => {
    const baseline = canonicalExport([
      { armId: "bm25", queryId: "q1", score: 0.1, latencyMs: 2, tokensUsed: 0 },
      { armId: "bm25", queryId: "q2", score: 0.2, latencyMs: 3, tokensUsed: 0 },
    ]);
    const candidate = canonicalExport([
      { armId: "bm25", queryId: "q1", score: 0.4, latencyMs: 5, tokensUsed: 10 },
      { armId: "bm25", queryId: "q2", score: 0.2, latencyMs: 7, tokensUsed: 20 },
    ]);
    const comparison = comparePerQueryExports(baseline, candidate);
    expect(comparison.n).toBe(2);
    expect(comparison.wins).toBe(1);
    expect(comparison.losses).toBe(0);
    expect(comparison.ties).toBe(1);
    expect(comparison.baselineMean).toBe(0.15);
    expect(comparison.candidateMean).toBe(0.3);
    expect(comparison.meanDelta).toBe(0.15);
    expect(comparison.baselineLatencyMs).toBe(5);
    expect(comparison.candidateLatencyMs).toBe(12);
    expect(comparison.candidateTokensUsed).toBe(30);
    expect(comparison.canonical).toBe(true);
    expect(comparison.queryIds).toEqual(["q1", "q2"]);

    // Within one export: compare bm25 against cortex_tier_a by queryId.
    const multiArm = canonicalExport([
      { armId: "bm25", queryId: "q1", score: 0.1 },
      { armId: "bm25", queryId: "q2", score: 0.2 },
      { armId: "cortex_tier_a", queryId: "q1", score: 0.6 },
      { armId: "cortex_tier_a", queryId: "q2", score: 0.1 },
    ]);
    const armCompare = comparePerQueryExports(multiArm, multiArm, {
      baselineArm: "bm25",
      candidateArm: "cortex_tier_a",
    });
    expect(armCompare.wins).toBe(1);
    expect(armCompare.losses).toBe(1);
    expect(armCompare.baselineArmIds).toEqual(["bm25"]);
    expect(armCompare.candidateArmIds).toEqual(["cortex_tier_a"]);

    // Missing query id in candidate.
    const missingOne = canonicalExport([
      { armId: "bm25", queryId: "q1", score: 0.4 },
    ]);
    let missingError: unknown;
    try {
      comparePerQueryExports(baseline, missingOne);
    } catch (error) {
      missingError = error;
    }
    expect(parseErrorCode(missingError)).toBe("missing_query_ids");
    expect(String(missingError)).toContain("missing from candidate: 1");
    // Reversed direction is also rejected.
    expect(() => comparePerQueryExports(missingOne, baseline)).toThrow(
      /missing_query_ids/u,
    );

    // Duplicate (armId, queryId) rows are rejected on creation and parsing.
    let duplicateError: unknown;
    try {
      canonicalExport([
        { armId: "bm25", queryId: "q1", score: 0.1 },
        { armId: "bm25", queryId: "q1", score: 0.2 },
      ]);
    } catch (error) {
      duplicateError = error;
    }
    expect(parseErrorCode(duplicateError)).toBe("duplicate_query_id");

    // Mismatched split hash is rejected before pairing.
    const otherSplit = canonicalExport(
      [
        { armId: "bm25", queryId: "q1", score: 0.4 },
        { armId: "bm25", queryId: "q2", score: 0.2 },
      ],
      SPLIT_B,
    );
    let splitError: unknown;
    try {
      comparePerQueryExports(baseline, otherSplit);
    } catch (error) {
      splitError = error;
    }
    expect(parseErrorCode(splitError)).toBe("split_hash_mismatch");

    // Record suiteId must match the export suiteId.
    const badRecordSuite = createPerQueryExport({
      suiteId: "beir_nfcorpus_full",
      splitHash: SPLIT_A,
      records: [
        {
          armId: "bm25",
          queryId: "q1",
          score: 0.1,
          latencyMs: 1,
          tokensUsed: 0,
        },
      ],
    });
    const mismatchedRecordRaw = {
      ...badRecordSuite,
      records: [
        { ...badRecordSuite.records[0], suiteId: "beir_scifact_full" },
      ],
    };
    expect(() => parsePerQueryExport(mismatchedRecordRaw)).toThrow(
      /record_suite_mismatch/u,
    );
  });

  test("fixture and mock promotion to canonical are rejected", () => {
    const canonical = canonicalExport([
      { armId: "cortex_tier_a", queryId: "q1", score: 0.5 },
    ]);
    let createPromotion: unknown;
    try {
      createPerQueryExport({
        suiteId: "fixture.beir_nfcorpus_full",
        fixture: true,
        canonicalEligible: true,
        splitHash: SPLIT_A,
        records: [
          { armId: "arm", queryId: "q1", score: 1, latencyMs: 1, tokensUsed: 0 },
        ],
      });
    } catch (error) {
      createPromotion = error;
    }
    expect(parseErrorCode(createPromotion)).toBe("fixture_promotion");

    const fixturePromotedRaw = resealRawExport({
      suiteId: canonical.suiteId,
      origin: "cortex_authored",
      fixture: true,
      mock: false,
      canonicalEligible: true,
      splitHash: SPLIT_A,
      records: canonical.records,
    });
    let parsePromotion: unknown;
    try {
      parsePerQueryExport(fixturePromotedRaw);
    } catch (error) {
      parsePromotion = error;
    }
    expect(parseErrorCode(parsePromotion)).toBe("fixture_promotion");

    const mockPromotedRaw = resealRawExport({
      suiteId: canonical.suiteId,
      origin: "external",
      fixture: false,
      mock: true,
      canonicalEligible: true,
      splitHash: SPLIT_A,
      records: canonical.records,
    });
    expect(() => parsePerQueryExport(mockPromotedRaw)).toThrow(
      /fixture_promotion/u,
    );

    const fixtureExport = createPerQueryExport({
      suiteId: "fixture.beir_nfcorpus_full",
      fixture: true,
      splitHash: SPLIT_A,
      records: [
        { armId: "arm", queryId: "q1", score: 0.5, latencyMs: 1, tokensUsed: 0 },
      ],
    });
    const fixtureCandidate = createPerQueryExport({
      suiteId: "fixture.beir_nfcorpus_full",
      fixture: true,
      splitHash: SPLIT_A,
      records: [
        { armId: "arm", queryId: "q1", score: 0.7, latencyMs: 1, tokensUsed: 0 },
      ],
    });
    let promotionError: unknown;
    try {
      comparePerQueryExports(fixtureExport, fixtureCandidate);
    } catch (error) {
      promotionError = error;
    }
    expect(parseErrorCode(promotionError)).toBe("fixture_promotion");
    // Explicitly opting out of canonical requirement allows fixture controls.
    const fixtureCompare = comparePerQueryExports(fixtureExport, fixtureCandidate, {
      requireCanonical: false,
    });
    expect(fixtureCompare.canonical).toBe(false);
    expect(fixtureCompare.wins).toBe(1);
    // A canonical export can never be compared against a fixture candidate by default.
    expect(() =>
      comparePerQueryExports(canonical, fixtureCandidate),
    ).toThrow(/fixture_promotion/u);
  });
});

/* ------------------------------------------- arm runtime identity checks */

describe("verifyArmRuntimeIdentity", () => {
  test("passes only when requested arm and declared models actually executed", () => {
    const bm25 = verifyArmRuntimeIdentity({
      requested: { armId: "bm25" },
      observed: {
        armId: "bm25",
        model: { embedder: "bm25-okapi", reranker: "none:bm25" },
      },
    });
    expect(bm25.status).toBe("pass");
    expect(bm25.ok).toBe(true);
    expect(bm25.canonicalEligible).toBe(true);
    expect(bm25.schema).toBe(ARM_RUNTIME_IDENTITY_SCHEMA);
    expect(Object.keys(bm25.roles).sort()).toEqual([...ARM_IDENTITY_ROLES].sort());

    const tierA = verifyArmRuntimeIdentity({
      requested: {
        armId: "cortex_tier_a",
        embedderId: "deterministic-multilingual-256",
        embedderDim: 256,
        rerankerId: "rerank:cpu-cross-v1",
      },
      observed: {
        armId: "cortex_tier_a",
        embedderId: "cortex-ngram-hash-v2@256",
        embedderDim: 256,
        rerankerId: "rerank:cpu-cross-v1",
        executed: true,
      },
    });
    expect(tierA.status).toBe("pass");
    expect(tierA.ok).toBe(true);
    expect(tierA.requiredRoles).toEqual(["embedder", "reranker"]);

    const tierC = verifyArmRuntimeIdentity({
      requested: {
        armId: "cortex_tier_c",
        embedderId: "embed-model-v1",
        embedderDim: 1024,
        rerankerId: "rerank-model-v1",
      },
      observed: {
        armId: "cortex_tier_c",
        embedderId: "openai-compatible:embed-model-v1",
        embedderDim: 1024,
        rerankerId: "rerank:rerank-model-v1",
        executed: true,
      },
      prerequisites: { embeddingEndpoint: true, rerankEndpoint: true },
    });
    expect(tierC.status).toBe("pass");
    expect(tierC.ok).toBe(true);
    expect(tierC.fallbackDetected).toBe(false);
    expect(tierC.roles.embedder.matched).toBe(true);
  });

  test("silent CPU fallback and degradation never pass", () => {
    const declared = {
      armId: "cortex_tier_c",
      embedderId: "embed-model-v1",
      rerankerId: "rerank-model-v1",
    };
    const declaredFallback = verifyArmRuntimeIdentity({
      requested: declared,
      observed: {
        armId: "cortex_tier_c",
        model: {
          embedder: "cortex-ngram-hash-v2@256",
          embedderDim: 256,
          reranker: "rerank:cpu-cross-v1",
          degradedRoles: {
            embedder: "embedding_endpoint_missing",
            reranker: "rerank_endpoint_missing",
          },
        },
        executed: true,
      },
    });
    expect(declaredFallback.ok).toBe(false);
    expect(declaredFallback.status).toBe("degraded");
    expect(declaredFallback.status).not.toBe("pass");
    expect(declaredFallback.fallbackDetected).toBe(true);
    const fallbackCodes = declaredFallback.reasons.map((reason) => reason.code);
    expect(fallbackCodes).toContain("silent_cpu_fallback:embedder");
    expect(fallbackCodes).toContain("silent_cpu_fallback:reranker");
    expect(fallbackCodes).toContain("degraded_role:embedder");
    expect(declaredFallback.roles.embedder.status).toBe("degraded");

    // Silent fallback is still detected when degradedRoles is omitted.
    const silentFallback = verifyArmRuntimeIdentity({
      requested: declared,
      observed: {
        armId: "cortex_tier_c",
        embedderId: "cortex-ngram-hash-v2@256",
        rerankerId: "rerank:cpu-cross-v1",
        executed: true,
      },
    });
    expect(silentFallback.ok).toBe(false);
    expect(silentFallback.status).toBe("degraded");
    expect(silentFallback.fallbackDetected).toBe(true);
    expect(silentFallback.reasons.map((reason) => reason.code)).toContain(
      "silent_cpu_fallback:embedder",
    );

    // Non-CPU identity mismatch is a mismatch, not a pass.
    const wrongModel = verifyArmRuntimeIdentity({
      requested: declared,
      observed: {
        armId: "cortex_tier_c",
        embedderId: "openai-compatible:other-model",
        rerankerId: "rerank:rerank-model-v1",
        executed: true,
      },
    });
    expect(wrongModel.ok).toBe(false);
    expect(wrongModel.status).toBe("mismatch");
    expect(wrongModel.reasons.map((reason) => reason.code)).toContain(
      "identity_mismatch:embedder",
    );

    // Derived grid extra: observed CPU for tier C without declarations also fails.
    const undeclaredFallback = verifyArmRuntimeIdentity({
      requested: { armId: "cortex_tier_c" },
      observed: {
        armId: "cortex_tier_c",
        embedderId: "cortex-ngram-hash-v2@256",
        rerankerId: "rerank:cpu-cross-v1",
      },
    });
    expect(undeclaredFallback.status).toBe("degraded");
    expect(undeclaredFallback.fallbackDetected).toBe(true);
  });

  test("unavailable prerequisites are explicitly unmeasured and never pass", () => {
    const declared = {
      armId: "cortex_tier_c",
      embedderId: "embed-model-v1",
      rerankerId: "rerank-model-v1",
    };
    const observed = {
      armId: "cortex_tier_c",
      embedderId: "openai-compatible:embed-model-v1",
      embedderDim: 1024,
      rerankerId: "rerank:rerank-model-v1",
      executed: true,
    };
    const missingEmbedding = verifyArmRuntimeIdentity({
      requested: declared,
      observed,
      prerequisites: { embeddingEndpoint: false, rerankEndpoint: true },
    });
    expect(missingEmbedding.ok).toBe(false);
    expect(missingEmbedding.status).toBe("unmeasured");
    expect(missingEmbedding.unmeasured).toBe(true);
    expect(missingEmbedding.reasons.map((reason) => reason.code)).toContain(
      "prerequisite_unavailable:embeddingEndpoint",
    );

    const fromEnv = verifyArmRuntimeIdentity({
      requested: declared,
      observed,
      env: { CORTEX_LLM_MODEL: "reader-model" },
    });
    expect(fromEnv.ok).toBe(false);
    expect(fromEnv.status).toBe("unmeasured");
    expect(fromEnv.reasons.map((reason) => reason.code)).toEqual(
      expect.arrayContaining([
        "prerequisite_unavailable:embeddingEndpoint",
        "prerequisite_unavailable:rerankEndpoint",
      ]),
    );

    const notExecuted = verifyArmRuntimeIdentity({
      requested: declared,
      observed: { ...observed, executed: false },
    });
    expect(notExecuted.status).toBe("unmeasured");
    expect(notExecuted.ok).toBe(false);
    const noObserved = verifyArmRuntimeIdentity({ requested: declared });
    expect(noObserved.status).toBe("unmeasured");
    expect(noObserved.ok).toBe(false);
    expect(noObserved.reasons.map((reason) => reason.code)).toContain(
      "arm_not_executed",
    );

    const wrongArm = verifyArmRuntimeIdentity({
      requested: declared,
      observed: { ...observed, armId: "bm25" },
    });
    expect(wrongArm.ok).toBe(false);
    expect(wrongArm.status).toBe("mismatch");
    expect(wrongArm.reasons.map((reason) => reason.code)).toContain("arm_mismatch");

    const wrongDim = verifyArmRuntimeIdentity({
      requested: { ...declared, embedderDim: 768 },
      observed,
    });
    expect(wrongDim.status).toBe("mismatch");
    expect(wrongDim.reasons.map((reason) => reason.code)).toContain(
      "embedder_dim_mismatch",
    );
  });

  test("distinct reader/judge identity check and QA prerequisites", () => {
    const requested = {
      armId: "cortex_tier_a",
      embedderId: "deterministic-multilingual-256",
      rerankerId: "rerank:cpu-cross-v1",
      readerId: "http:reader-model-v1",
      judgeId: "http:judge:reader-model-v1",
      requiresReader: true,
      requiresJudge: true,
    };
    const observed = {
      armId: "cortex_tier_a",
      embedderId: "cortex-ngram-hash-v2@256",
      rerankerId: "rerank:cpu-cross-v1",
      readerModel: "http:reader-model-v1",
      judgeModel: "http:judge:reader-model-v1",
      retrievalOnly: false,
      qa: {
        n: 470,
        readerModel: "http:reader-model-v1",
        judgeModel: "http:judge:reader-model-v1",
      },
      executed: true,
    };
    const distinct = verifyArmRuntimeIdentity({
      requested,
      observed,
      prerequisites: { reader: true, judge: true },
    });
    expect(distinct.status).toBe("pass");
    expect(distinct.ok).toBe(true);
    expect(distinct.roles.reader.observed).toBe("http:reader-model-v1");
    expect(distinct.roles.judge.observed).toBe("http:judge:reader-model-v1");

    // Declared reader and judge sharing the same identity fail.
    const sameDeclared = verifyArmRuntimeIdentity({
      requested: {
        ...requested,
        judgeId: "http:reader-model-v1",
      },
      observed: {
        ...observed,
        judgeModel: "http:reader-model-v1",
      },
      prerequisites: { reader: true, judge: true },
    });
    expect(sameDeclared.ok).toBe(false);
    expect(sameDeclared.status).toBe("mismatch");
    expect(sameDeclared.reasons.map((reason) => reason.code)).toContain(
      "reader_judge_same_identity",
    );

    // Declared distinct but observed same adapter identity also fails.
    const sameObserved = verifyArmRuntimeIdentity({
      requested,
      observed: {
        ...observed,
        judgeModel: "http:reader-model-v1",
      },
      prerequisites: { reader: true, judge: true },
    });
    expect(sameObserved.ok).toBe(false);
    expect(sameObserved.status).toBe("mismatch");
    expect(sameObserved.reasons.map((reason) => reason.code)).toContain(
      "reader_judge_same_identity",
    );

    // A required judge that did not execute is not a pass.
    const missingJudge = verifyArmRuntimeIdentity({
      requested,
      observed: {
        ...observed,
        judgeModel: null,
        qa: { n: 470, readerModel: "http:reader-model-v1" },
      },
      prerequisites: { reader: true, judge: true },
    });
    expect(missingJudge.ok).toBe(false);
    expect(missingJudge.status).toBe("mismatch");
    expect(missingJudge.reasons.map((reason) => reason.code)).toContain(
      "missing_observed_identity:judge",
    );

    // Retrieval-only when QA is required is unmeasured, never pass.
    const retrievalOnly = verifyArmRuntimeIdentity({
      requested,
      observed: { ...observed, retrievalOnly: true },
      prerequisites: { reader: true, judge: true },
    });
    expect(retrievalOnly.ok).toBe(false);
    expect(retrievalOnly.status).toBe("unmeasured");
    expect(retrievalOnly.reasons.map((reason) => reason.code)).toContain(
      "retrieval_only",
    );

    // Missing reader/judge prerequisite is unmeasured even with declarations.
    const missingJudgePrereq = verifyArmRuntimeIdentity({
      requested,
      observed,
      prerequisites: { reader: true, judge: false },
    });
    expect(missingJudgePrereq.ok).toBe(false);
    expect(missingJudgePrereq.status).toBe("unmeasured");
    expect(missingJudgePrereq.reasons.map((reason) => reason.code)).toContain(
      "prerequisite_unavailable:judge",
    );
  });
});
