/**
 * Hermetic assertions for the zero-key ONNX demo.
 *
 * No model download and no network: the harness runs with an injected mock
 * pipeline factory. The test proves the fixture promise (zero shared words),
 * the metric/abstention/forbidden logic, the crypto-shred cascade, and that the
 * written report leaks no secret and no user path.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildMockFactory,
  cosine,
  ONNX_SETUP_HINT,
  runDemo,
  type RunDemoResult,
} from "../src/run.ts";
import { mockConceptOf, mockPipeline } from "../src/mock-pipeline.ts";
import {
  FORBIDDEN_TOKENS,
  PAIRS,
  brokenLexicalBridges,
  sharedContentWords,
} from "../src/scenario.ts";

describe("zero-key ONNX fixture", () => {
  test("every German↔English pair shares zero surface words", () => {
    expect(brokenLexicalBridges()).toEqual([]);
    for (const pair of PAIRS) {
      expect(sharedContentWords(pair.document, pair.query)).toEqual([]);
      expect(pair.document.length).toBeGreaterThan(20);
      expect(pair.query.length).toBeGreaterThan(15);
    }
    expect(PAIRS.filter((pair) => pair.direction === "de-doc")).toHaveLength(5);
    expect(PAIRS.filter((pair) => pair.direction === "en-doc")).toHaveLength(5);
  });

  test("the mock pipeline places a document and its cross-lingual query together", async () => {
    for (const pair of PAIRS) {
      const doc = await mockPipeline(pair.document);
      const query = await mockPipeline(`query:${pair.query}`);
      expect(cosine(doc.data as Float32Array, query.data as Float32Array)).toBeGreaterThan(0.999);
      expect(mockConceptOf(pair.document)).toBe(mockConceptOf(pair.query));
    }
    const know = await mockPipeline("notice period for corporate accounts");
    const offTopic = await mockPipeline("Which lunar hockey team won the ice championship?");
    expect(cosine(know.data as Float32Array, offTopic.data as Float32Array)).toBeLessThan(0.001);
  });

  test("the real path prints actionable install instructions", () => {
    expect(ONNX_SETUP_HINT).toContain("@huggingface/transformers");
    expect(ONNX_SETUP_HINT).toContain("--offline-mock");
  });
});

describe("zero-key ONNX demo harness", () => {
  let result: RunDemoResult;
  let resultsDir: string;

  beforeAll(async () => {
    resultsDir = mkdtempSync(join(tmpdir(), "zero-key-onnx-"));
    result = await runDemo({
      offlineMock: true,
      quiet: true,
      resultsDir,
      pipelineFactory: buildMockFactory(256),
    });
  });

  afterAll(() => {
    rmSync(resultsDir, { recursive: true, force: true });
  });

  test("all gates pass and every pair is recalled cross-lingually", () => {
    const report = result.report;
    expect(report.verdict.pass).toBe(true);
    expect(report.verdict.failures).toEqual([]);
    expect(report.mode).toBe("offline-mock");
    expect(report.metrics.expectedHits).toBe(PAIRS.length);
    expect(report.metrics.recallAt3).toBe(1);
    expect(report.metrics.recallAt3DeDoc).toBe(1);
    expect(report.metrics.recallAt3EnDoc).toBe(1);
    expect(report.metrics.mrrAt3).toBe(1);
    expect(report.gates.length).toBe(8);
    expect(report.gates.every((gate) => gate.pass)).toBe(true);
    for (const probe of report.probes) expect(probe.rank).toBe(1);
  });

  test("off-corpus query abstains and no confidential token leaks", () => {
    const report = result.report;
    expect(report.abstention.abstained).toBe(true);
    expect(report.abstention.bestSim).toBeLessThanOrEqual(report.abstention.threshold);
    expect(report.forbidden.hits).toBe(0);
    expect(report.shred.secretRankBefore).toBe(1);
    expect(report.shred.secretQueryAbstained).toBe(true);
    expect(report.shred.secretForbiddenHits).toBe(0);
  });

  test("forget({ cryptoShred: true }) destroys the key and the plaintext", () => {
    const shred = result.report.shred;
    expect(shred.keysBefore).toBe(1);
    expect(shred.keysAfter).toBe(0);
    expect(shred.contentNull).toBe(true);
    expect(shred.cryptoShredded).toBe(true);
    expect(shred.tombstones).toBeGreaterThanOrEqual(1);
    expect(shred.auditOk).toBe(true);
    expect(shred.auditEntries).toBeGreaterThan(0);
  });

  test("report is written, fast, and free of secrets and user paths", () => {
    const json = readFileSync(result.jsonPath, "utf8");
    const markdown = readFileSync(result.mdPath, "utf8");
    const parsed = JSON.parse(json) as typeof result.report;
    expect(parsed.suite_version).toBe("cortex/zero-key-onnx-demo@1");
    expect(parsed.verdict.pass).toBe(true);
    expect(parsed.environment.zeroApiKeys).toBe(true);
    expect(parsed.environment.router).toBe(false);
    expect(parsed.environment.gpu).toBe(false);
    for (const token of FORBIDDEN_TOKENS) {
      expect(json).not.toContain(token);
      expect(markdown).not.toContain(token);
    }
    expect(json).not.toContain("/home/");
    expect(json).not.toContain("/tmp/");
    expect(markdown).not.toContain("/home/");
    expect(markdown).not.toContain("/tmp/");
    expect(result.elapsedMs).toBeLessThan(2_000);
  });
});
