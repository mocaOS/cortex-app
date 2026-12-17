/**
 * Wave 45-49 (Group B-08) — reconciliation receipt integrity tests.
 *
 * Offline, read-only verification of the committed public-safe reconciliation
 * receipt (`cortex/reconciliation-receipt@1`) and its Markdown report:
 *  - schema integrity, canonical run declaration and exact executedAt,
 *  - all 7 frozen split hashes match `evals/tier-ladder/results/tier-comparison.json`,
 *  - zero leaks via `scanManifestLeaks()` on both JSON and Markdown,
 *  - clean External vs Cortex-authored separation with all 7 suites present,
 *  - Markdown headline numbers reconcile with the JSON receipt and the frozen
 *    canonical ladder receipt.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { scanManifestLeaks } from "../../credibility/src/manifest.ts";
import { findLeaks } from "../src/report.ts";

/* ------------------------------------------------------------------ types */

interface PairedStats {
  n: number;
  beforeMean: number;
  afterMean: number;
  meanDelta: number;
  wins: number;
  losses: number;
  ties: number;
  signTestP: number;
  ci95Delta: number[];
  verdict: string;
}

interface SuiteStats extends PairedStats {
  suite: string;
}

interface BlockStats {
  suites: string[];
  beforeComposite: number;
  afterComposite: number;
  compositeDelta: number;
  paired: PairedStats;
}

interface TierReconciliation {
  tier: string;
  overall: PairedStats;
  bySuite: SuiteStats[];
  blocks: {
    external: BlockStats;
    cortexAuthored: BlockStats;
  };
}

interface LossRow {
  queryId: string;
  beforeScore: number;
  afterScore: number;
  delta: number;
  beforeTop1: string | null;
  beforeTop2: string | null;
  afterTop1: string | null;
  afterTop2: string | null;
  goldIds: string[];
  beforeRoute: string | null;
  afterRoute: string | null;
}

interface CrosslingualTierLoss {
  n: number;
  beforeMean: number;
  afterMean: number;
  meanDelta: number;
  wins: number;
  losses: number;
  ties: number;
  signTestP: number;
  ci95Delta: number[];
  verdict: string;
  queries: LossRow[];
}

interface KnownLimitation {
  id: string;
  value?: number;
  rounded?: number;
  before?: number;
  afterTierC?: number;
  afterTierD?: number;
  p95Ms?: number;
  p95Seconds?: number;
  failedChunks?: number;
  totalChunks?: number;
  graphComplete?: boolean;
}

interface ReconciliationReceipt {
  schema: string;
  executedAt: string;
  scale: string;
  mock: boolean;
  canonicalRun: {
    beforeCommit: string;
    intermediateCommit: string;
    canonicalCommit: string;
    releaseTag: string;
    executedAt: string;
    historicalReceipts: Array<{ commit: string; role: string }>;
  };
  answer: {
    canonicalRun: string;
    shift: string;
    tradeOff: string;
    verdict: string;
    verdictRationale: string;
  };
  queryDumpReconciliation: {
    bootstrap: { seed: number; resamples: number };
    records: { before: number; after: number; matched: number };
    overall: PairedStats;
    headlineVerdict: string;
    tiers: TierReconciliation[];
  };
  suiteClassification: {
    externalSuites: string[];
    cortexAuthoredSuites: string[];
    rule: string;
  };
  splitHashes: {
    matched: number;
    allMatch: boolean;
    suites: Array<{ suite: string; before: string | null; after: string | null; match: boolean }>;
  };
  canonicalLadderReceipt: {
    source: string;
    schema: string;
    executedAt: string;
    scale: string;
    mock: boolean;
    tiers: Array<{
      tier: string;
      label: string;
      macroComposite: number;
      allSuitesComposite: number;
      deltaVsTierA: number;
      multihopBlock: { score: number; deltaVsC: number; ratioVsC: number };
      queryLatency: { p50Ms: number; p95Ms: number; count: number };
      forbiddenHits: number;
      providerErrors: number;
    }>;
  };
  snapshotCompatibility: {
    matchedPairs: number;
    compatiblePairs: number;
    incompatiblePairs: number;
    identicalEvidenceCorpusPairs: number;
    evidenceCorpusSha256Matches: string;
    schemaIdenticalPairs: number;
    additiveSchemaOnly: boolean;
    addedTables: string[];
    removedTables: string[];
    addedColumns: Array<{ table: string; columns: string[] }>;
    removedColumns: string[];
    columnTypeChanges: string[];
    evidenceContentHashMismatches: number;
    graphGrowth: {
      beliefs: { before: number; after: number; delta: number };
      evidenceLinks: { before: number; after: number; delta: number };
    };
    crosslingual: {
      splitHash: string | null;
      evidenceFingerprintBefore: string | null;
      evidenceFingerprintAfter: string | null;
      evidenceRows: number | null;
      tierCSnapshot: { beliefs: number | null; entities: number | null; relations: number | null };
      tierDSnapshot: {
        beliefs: { before: number | null; after: number | null; delta: number | null };
        entities: { before: number | null; after: number | null; delta: number | null };
        relations: { before: number | null; after: number | null; delta: number | null };
        communitySummaries: { before: number | null; after: number | null; delta: number | null };
        claimFacets: { before: number | null; after: number | null; delta: number | null };
        evidenceLinks: { before: number | null; after: number | null; delta: number | null };
      };
    };
  };
  vectorDrift: {
    suite: string;
    tiers: string[];
    evidenceRows: number;
    commonVectors: number;
    byteIdenticalRows: number;
    driftedRows: number;
    cosineRange: [number, number];
    minCosine: number;
    medianCosine: number;
    meanCosine: number;
    maxCosineDrift: number;
    maxL2Distance: number;
    maxAbsDiff: number;
    evidenceContentHashMismatches: number;
    driftedEvidenceIds: string[];
  };
  causalAttribution: {
    classification: string;
    primaryCommits: string[];
    function: string;
    mechanism: string;
    pprWeight: { collapsed: number; restored: number; profile: string };
    affectedQueries: string[];
    preserveDiagnostics: Array<{ queryId: string; profile: string; preserve: boolean }>;
    crosslingualLosses: {
      tierC: CrosslingualTierLoss;
      tierD: CrosslingualTierLoss;
    };
    ruledOut: Array<{ id: string; name: string; verifiedRankingNeutralOnTheseQueries: boolean; evidence: string }>;
  };
  knownLimitations: KnownLimitation[];
  nextWaveAblation: {
    recommendation: string;
    candidateAblation: string;
    guardrails: string[];
  };
}

interface TierComparisonSuite {
  suite: string;
  score: number;
  byHopDepth?: Record<string, { score: number }>;
}

interface TierComparisonTier {
  tier: string;
  label: string;
  macroComposite: number;
  allSuitesComposite: number;
  deltaVsTierA: number;
  multihopBlock: { score: number; deltaVsC: number; ratioVsC: number };
  queryLatency: { p50Ms: number; p95Ms: number; count: number };
  forbiddenHits: number;
  usage: { providerErrors: number };
  graph: { beliefs: number; evidenceLinks: number };
  enrichment: { failedChunks: number; totalChunks: number; graphComplete: boolean };
  suites: TierComparisonSuite[];
}

interface TierComparisonReceipt {
  schema: string;
  executedAt: string;
  scale: string;
  mock: boolean;
  suites: Array<{ id: string; splitHash: string }>;
  tiers: TierComparisonTier[];
}

/* ----------------------------------------------------------------- helpers */

const HERE = import.meta.dir;
const RESULTS_DIR = join(HERE, "..", "results");
const JSON_PATH = join(RESULTS_DIR, "reconciliation-2026-12-11-vs-17.json");
const MD_PATH = join(RESULTS_DIR, "reconciliation-2026-12-11-vs-17.md");
const TIER_COMPARISON_PATH = join(RESULTS_DIR, "tier-comparison.json");

const rawJson = readFileSync(JSON_PATH, "utf8");
const rawMd = readFileSync(MD_PATH, "utf8");
const receipt = JSON.parse(rawJson) as ReconciliationReceipt;
const tierReceipt = JSON.parse(readFileSync(TIER_COMPARISON_PATH, "utf8")) as TierComparisonReceipt;

const EXPECTED_SUITES = [
  "musique_2wiki",
  "beir_scifact",
  "longmemeval",
  "crosslingual_semantic",
  "graphrag_governance",
  "multihop_hidden_bridge",
  "crossdoc_synthesis",
];
const EXPECTED_EXTERNAL = ["musique_2wiki", "beir_scifact", "longmemeval"];
const EXPECTED_CORTEX = [
  "crosslingual_semantic",
  "graphrag_governance",
  "multihop_hidden_bridge",
  "crossdoc_synthesis",
];
const VALID_VERDICTS = new Set(["improved", "regressed", "inconclusive"]);

function must<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Error(`missing ${label}`);
  return value;
}

function expectedVerdict(stats: PairedStats): string {
  if (stats.n === 0) return "inconclusive";
  const lower = must(stats.ci95Delta[0], "ci lower");
  const upper = must(stats.ci95Delta[1], "ci upper");
  if (lower > 1e-6) return "improved";
  if (upper < -1e-6) return "regressed";
  return "inconclusive";
}

function fmt(value: number, digits = 4): string {
  return value.toFixed(digits);
}

function signed(value: number, digits = 4): string {
  const out = value.toFixed(digits);
  return value > 0 ? `+${out}` : out;
}

function pctSigned(value: number, digits = 2): string {
  const out = value.toFixed(digits);
  return value > 0 ? `+${out}` : out;
}

function fmtP(value: number): string {
  return value.toPrecision(4);
}

function fmtCi(ci: readonly number[]): string {
  const lower = must(ci[0], "ci lower");
  const upper = must(ci[1], "ci upper");
  return `[${lower.toFixed(4)}, ${upper.toFixed(4)}]`;
}

function fmtInt(value: number): string {
  return value.toLocaleString("en-US");
}

function expectedOverallRow(tier: string, stats: PairedStats): string {
  return (
    `| **${tier}** | ${stats.n} | ${fmt(stats.beforeMean)} | ${fmt(stats.afterMean)} | ` +
    `${signed(stats.meanDelta)} | ${fmtCi(stats.ci95Delta)} | ${stats.wins} | ${stats.losses} | ` +
    `${stats.ties} | ${fmtP(stats.signTestP)} | **${stats.verdict}** |`
  );
}

function expectedSuiteRow(tier: string, stats: SuiteStats): string {
  return (
    `| **${tier}** | \`${stats.suite}\` | ${stats.n} | ${fmt(stats.beforeMean)} | ` +
    `${fmt(stats.afterMean)} | ${signed(stats.meanDelta)} | ${fmtCi(stats.ci95Delta)} | ` +
    `${stats.wins} | ${stats.losses} | ${stats.ties} | ${fmtP(stats.signTestP)} | **${stats.verdict}** |`
  );
}

function expectedBlockRow(tier: string, block: BlockStats): string {
  const stats = block.paired;
  return (
    `| **${tier}** | ${stats.n} | ${fmt(stats.beforeMean)} | ${fmt(stats.afterMean)} | ` +
    `${signed(stats.meanDelta)} | ${fmtCi(stats.ci95Delta)} | ${stats.wins} | ${stats.losses} | ` +
    `${stats.ties} | ${fmtP(stats.signTestP)} | **${stats.verdict}** | ` +
    `${fmt(block.beforeComposite)} | ${fmt(block.afterComposite)} | ${signed(block.compositeDelta)} |`
  );
}

function validateStats(stats: PairedStats, label: string): void {
  expect(Number.isInteger(stats.n)).toBe(true);
  expect(stats.n).toBeGreaterThan(0);
  expect(Number.isFinite(stats.beforeMean)).toBe(true);
  expect(Number.isFinite(stats.afterMean)).toBe(true);
  expect(Number.isFinite(stats.meanDelta)).toBe(true);
  expect(stats.wins + stats.losses + stats.ties).toBe(stats.n);
  expect(stats.signTestP).toBeGreaterThanOrEqual(0);
  expect(stats.signTestP).toBeLessThanOrEqual(1);
  expect(stats.ci95Delta.length).toBe(2);
  const lower = must(stats.ci95Delta[0], `${label} ci lower`);
  const upper = must(stats.ci95Delta[1], `${label} ci upper`);
  expect(Number.isFinite(lower)).toBe(true);
  expect(Number.isFinite(upper)).toBe(true);
  expect(lower).toBeLessThanOrEqual(upper);
  expect(VALID_VERDICTS.has(stats.verdict)).toBe(true);
  expect(stats.verdict).toBe(expectedVerdict(stats));
}

/* ------------------------------------------------------------------- tests */

describe("reconciliation receipt — canonical declaration and schema", () => {
  test("declares the canonical run, historical receipts and exact executedAt", () => {
    expect(receipt.schema).toBe("cortex/reconciliation-receipt@1");
    expect(receipt.canonicalRun).toMatchObject({
      beforeCommit: "2f7e6bd",
      intermediateCommit: "9a21ead",
      canonicalCommit: "d2bcf9f",
      releaseTag: "v2.0.1",
      executedAt: "2026-12-17T14:38:09.932Z",
    });
    expect(receipt.executedAt).toBe("2026-12-17T14:38:09.932Z");
    expect(receipt.scale).toBe("standard");
    expect(receipt.mock).toBe(false);
    expect(receipt.canonicalRun.historicalReceipts.map((entry) => entry.commit)).toEqual([
      "2f7e6bd",
      "9a21ead",
    ]);
    expect(receipt.canonicalRun.historicalReceipts.every((entry) => entry.role === "historical")).toBe(true);
    expect(receipt.answer.verdict).toBe("inconclusive");
    expect(receipt.answer.verdictRationale.length).toBeGreaterThan(20);
    expect(receipt.queryDumpReconciliation.headlineVerdict).toBe("inconclusive");
    expect(receipt.answer.canonicalRun).toContain("d2bcf9f");
    expect(receipt.answer.canonicalRun).toContain("v2.0.1");

    for (const needle of ["d2bcf9f", "v2.0.1", "2f7e6bd", "9a21ead", "2026-12-17T14:38:09.932Z"]) {
      expect(rawMd).toContain(needle);
    }
  });

  test("canonical ladder receipt metadata matches tier-comparison.json", () => {
    expect(receipt.canonicalLadderReceipt.source).toBe(
      "evals/tier-ladder/results/tier-comparison.json",
    );
    expect(receipt.canonicalLadderReceipt.schema).toBe(tierReceipt.schema);
    expect(receipt.canonicalLadderReceipt.executedAt).toBe(tierReceipt.executedAt);
    expect(receipt.canonicalLadderReceipt.scale).toBe(tierReceipt.scale);
    expect(receipt.canonicalLadderReceipt.mock).toBe(tierReceipt.mock);
    expect(receipt.canonicalLadderReceipt.tiers.map((t) => t.tier)).toEqual([
      "A",
      "B",
      "C",
      "D",
    ]);
  });

  test("paired statistics are complete and self-consistent for Tiers A-D and all 7 suites", () => {
    const dump = receipt.queryDumpReconciliation;
    expect(dump.bootstrap).toEqual({ seed: 42, resamples: 2000 });
    expect(dump.records).toEqual({ before: 1120, after: 1120, matched: 1120 });
    validateStats(dump.overall, "overall");
    expect(dump.overall.n).toBe(1120);
    expect(dump.tiers.map((t) => t.tier)).toEqual(["A", "B", "C", "D"]);

    for (const tier of dump.tiers) {
      validateStats(tier.overall, `tier ${tier.tier} overall`);
      expect(tier.overall.n).toBe(280);
      expect(tier.overall.verdict).toBe("inconclusive");
      expect(tier.bySuite.map((s) => s.suite)).toEqual(EXPECTED_SUITES);
      for (const suite of tier.bySuite) {
        validateStats(suite, `tier ${tier.tier} ${suite.suite}`);
      }
      const suiteN = tier.bySuite.reduce((sum, suite) => sum + suite.n, 0);
      expect(suiteN).toBe(tier.overall.n);
      expect(tier.bySuite.reduce((sum, suite) => sum + suite.wins, 0)).toBe(tier.overall.wins);
      expect(tier.bySuite.reduce((sum, suite) => sum + suite.losses, 0)).toBe(tier.overall.losses);
      expect(tier.bySuite.reduce((sum, suite) => sum + suite.ties, 0)).toBe(tier.overall.ties);
    }
  });
});

describe("reconciliation receipt — frozen split hashes", () => {
  test("all 7 split hashes match evals/tier-ladder/results/tier-comparison.json", () => {
    expect(receipt.splitHashes.matched).toBe(7);
    expect(receipt.splitHashes.allMatch).toBe(true);
    expect(receipt.splitHashes.suites.map((s) => s.suite)).toEqual(EXPECTED_SUITES);
    expect(tierReceipt.suites.map((s) => s.id)).toEqual(EXPECTED_SUITES);
    for (const suite of receipt.splitHashes.suites) {
      const canonical = must(
        tierReceipt.suites.find((entry) => entry.id === suite.suite),
        `tier-comparison suite ${suite.suite}`,
      );
      expect(suite.before).toBe(canonical.splitHash);
      expect(suite.after).toBe(canonical.splitHash);
      expect(suite.before).toBe(suite.after);
      expect(suite.match).toBe(true);
      expect(rawMd).toContain(canonical.splitHash);
    }
  });
});

describe("reconciliation receipt — public-safety leak scan", () => {
  test("scanManifestLeaks returns zero hits on both JSON and Markdown", () => {
    expect(scanManifestLeaks(rawJson)).toEqual([]);
    expect(scanManifestLeaks(rawMd)).toEqual([]);
    expect(findLeaks(rawJson)).toEqual([]);
    expect(findLeaks(rawMd)).toEqual([]);
    expect(rawJson).not.toContain("/home/");
    expect(rawMd).not.toContain("/home/");
  });
});

describe("reconciliation receipt — External vs Cortex-authored separation", () => {
  test("classifications are disjoint, cover all 7 suites, and blocks match", () => {
    const { externalSuites, cortexAuthoredSuites } = receipt.suiteClassification;
    expect(externalSuites).toEqual(EXPECTED_EXTERNAL);
    expect(cortexAuthoredSuites).toEqual(EXPECTED_CORTEX);
    expect(new Set([...externalSuites, ...cortexAuthoredSuites]).size).toBe(7);
    expect(externalSuites.some((suite) => cortexAuthoredSuites.includes(suite))).toBe(false);

    for (const tier of receipt.queryDumpReconciliation.tiers) {
      expect(tier.blocks.external.suites).toEqual(EXPECTED_EXTERNAL);
      expect(tier.blocks.cortexAuthored.suites).toEqual(EXPECTED_CORTEX);
      validateStats(tier.blocks.external.paired, `tier ${tier.tier} external block`);
      validateStats(tier.blocks.cortexAuthored.paired, `tier ${tier.tier} cortex block`);

      const externalSuiteN = tier.bySuite
        .filter((suite) => EXPECTED_EXTERNAL.includes(suite.suite))
        .reduce((sum, suite) => sum + suite.n, 0);
      const cortexSuiteN = tier.bySuite
        .filter((suite) => EXPECTED_CORTEX.includes(suite.suite))
        .reduce((sum, suite) => sum + suite.n, 0);
      expect(tier.blocks.external.paired.n).toBe(externalSuiteN);
      expect(tier.blocks.cortexAuthored.paired.n).toBe(cortexSuiteN);
    }
  });

  test("all 7 suites including losses are present in Markdown", () => {
    for (const suite of EXPECTED_SUITES) {
      expect(rawMd).toContain(`\`${suite}\``);
    }
    expect(rawMd).toContain("### 3.1 External slices");
    expect(rawMd).toContain("### 3.2 Cortex-authored suites");

    const tierB = must(
      receipt.queryDumpReconciliation.tiers.find((tier) => tier.tier === "B"),
      "tier B",
    );
    const beirB = must(
      tierB.bySuite.find((suite) => suite.suite === "beir_scifact"),
      "tier B beir_scifact",
    );
    expect(beirB.losses).toBe(11);
    expect(beirB.verdict).toBe("regressed");

    const tierC = must(
      receipt.queryDumpReconciliation.tiers.find((tier) => tier.tier === "C"),
      "tier C",
    );
    const crossC = must(
      tierC.bySuite.find((suite) => suite.suite === "crosslingual_semantic"),
      "tier C crosslingual",
    );
    expect(crossC.losses).toBe(3);
    expect(crossC.wins).toBe(0);

    const tierD = must(
      receipt.queryDumpReconciliation.tiers.find((tier) => tier.tier === "D"),
      "tier D",
    );
    const crossD = must(
      tierD.bySuite.find((suite) => suite.suite === "crosslingual_semantic"),
      "tier D crosslingual",
    );
    expect(crossD.losses).toBe(4);
    expect(crossD.wins).toBe(0);
    expect(crossD.verdict).toBe("regressed");
  });
});

describe("reconciliation receipt — Markdown reconciles with JSON and tier-comparison.json", () => {
  test("canonical headline table reconciles with tier-comparison.json", () => {
    expect(receipt.canonicalLadderReceipt.tiers.length).toBe(tierReceipt.tiers.length);
    for (const canonical of receipt.canonicalLadderReceipt.tiers) {
      const source = must(
        tierReceipt.tiers.find((tier) => tier.tier === canonical.tier),
        `tier-comparison tier ${canonical.tier}`,
      );
      expect(canonical.label).toBe(source.label);
      expect(canonical.macroComposite).toBeCloseTo(source.macroComposite, 6);
      expect(canonical.allSuitesComposite).toBeCloseTo(source.allSuitesComposite, 6);
      expect(canonical.deltaVsTierA).toBeCloseTo(source.deltaVsTierA, 6);
      expect(canonical.multihopBlock.score).toBeCloseTo(source.multihopBlock.score, 6);
      expect(canonical.multihopBlock.deltaVsC).toBeCloseTo(source.multihopBlock.deltaVsC, 6);
      expect(canonical.multihopBlock.ratioVsC).toBeCloseTo(source.multihopBlock.ratioVsC, 6);
      expect(canonical.queryLatency.p50Ms).toBeCloseTo(source.queryLatency.p50Ms, 6);
      expect(canonical.queryLatency.p95Ms).toBeCloseTo(source.queryLatency.p95Ms, 6);
      expect(canonical.forbiddenHits).toBe(source.forbiddenHits);
      expect(canonical.providerErrors).toBe(source.usage.providerErrors);

      const row =
        `| **${canonical.tier}** | ${canonical.label} | ${fmt(canonical.macroComposite, 2)} | ` +
        `${fmt(canonical.allSuitesComposite, 2)} | ${pctSigned(canonical.deltaVsTierA, 2)} | ` +
        `${fmt(canonical.queryLatency.p50Ms, 1)} ms | ${fmt(canonical.queryLatency.p95Ms, 1)} ms | ` +
        `${fmt(canonical.multihopBlock.score, 2)} | ${canonical.forbiddenHits} | ` +
        `${canonical.providerErrors} |`;
      expect(rawMd).toContain(row);
    }
  });

  test("all overall, per-suite and block table rows match the JSON receipt", () => {
    const dump = receipt.queryDumpReconciliation;
    expect(rawMd).toContain(
      `Overall across all matched pairs (all tiers): n=${dump.overall.n}, ` +
        `before ${fmt(dump.overall.beforeMean)}, after ${fmt(dump.overall.afterMean)}, ` +
        `mean Δ ${signed(dump.overall.meanDelta)}, 95% CI ${fmtCi(dump.overall.ci95Delta)}, ` +
        `W/L/T ${dump.overall.wins}/${dump.overall.losses}/${dump.overall.ties}, ` +
        `sign-test p=${fmtP(dump.overall.signTestP)} → **${dump.overall.verdict}**.`,
    );
    expect(rawMd).toContain(
      `Paired on exact \`(suite, queryId)\` keys: **${dump.records.matched}** matched pairs from ` +
        `${dump.records.before} Dec 11 records and ${dump.records.after} Dec 17 records.`,
    );

    for (const tier of dump.tiers) {
      expect(rawMd).toContain(expectedOverallRow(tier.tier, tier.overall));
      for (const suite of tier.bySuite) {
        expect(rawMd).toContain(expectedSuiteRow(tier.tier, suite));
      }
      expect(rawMd).toContain(expectedBlockRow(tier.tier, tier.blocks.external));
      expect(rawMd).toContain(expectedBlockRow(tier.tier, tier.blocks.cortexAuthored));
    }
  });

  test("causal attribution numbers, commits, queries and ruled-out items reconcile", () => {
    const ca = receipt.causalAttribution;
    expect(ca.primaryCommits).toEqual(["07ad959", "9a9f99e"]);
    expect(ca.function).toBe("shouldPreserveBalancedPprWeight");
    expect(ca.pprWeight).toEqual({ collapsed: 0.04, restored: 0.16, profile: "semantic" });
    expect(ca.affectedQueries).toEqual([
      "q:xl:antibiotic:de",
      "q:xl:preservation:paraphrase",
      "q:xl:retraction:de",
      "q:xl:cardiac:de",
    ]);
    expect(ca.ruledOut.map((entry) => entry.id)).toEqual(["W42-A1", "W42-A2"]);
    expect(ca.ruledOut.every((entry) => entry.verifiedRankingNeutralOnTheseQueries)).toBe(true);
    expect(ca.ruledOut[0]?.name.toLowerCase()).toContain("leg separation");
    expect(ca.ruledOut[1]?.name.toLowerCase()).toContain("abstention");

    const tierC = must(
      receipt.queryDumpReconciliation.tiers.find((tier) => tier.tier === "C"),
      "tier C",
    );
    const tierD = must(
      receipt.queryDumpReconciliation.tiers.find((tier) => tier.tier === "D"),
      "tier D",
    );
    const crossC = must(
      tierC.bySuite.find((suite) => suite.suite === "crosslingual_semantic"),
      "tier C crosslingual",
    );
    const crossD = must(
      tierD.bySuite.find((suite) => suite.suite === "crosslingual_semantic"),
      "tier D crosslingual",
    );
    expect(ca.crosslingualLosses.tierC.queries.length).toBe(crossC.losses);
    expect(ca.crosslingualLosses.tierD.queries.length).toBe(crossD.losses);
    expect(ca.crosslingualLosses.tierC.beforeMean).toBeCloseTo(crossC.beforeMean, 6);
    expect(ca.crosslingualLosses.tierC.afterMean).toBeCloseTo(crossC.afterMean, 6);
    expect(ca.crosslingualLosses.tierD.beforeMean).toBeCloseTo(crossD.beforeMean, 6);
    expect(ca.crosslingualLosses.tierD.afterMean).toBeCloseTo(crossD.afterMean, 6);
    for (const loss of [
      ...ca.crosslingualLosses.tierC.queries,
      ...ca.crosslingualLosses.tierD.queries,
    ]) {
      expect(loss.beforeScore).toBeCloseTo(1, 6);
      expect(loss.afterScore).toBeCloseTo(0.63093, 6);
      expect(loss.delta).toBeCloseTo(-0.36907, 6);
      expect(loss.beforeTop1).toBe(loss.goldIds[0] ?? null);
      expect(loss.afterTop1?.endsWith(":de")).toBe(true);
      const row =
        `| \`${loss.queryId}\` | ${fmt(loss.beforeScore, 6)} | ${fmt(loss.afterScore, 6)} | ` +
        `${signed(loss.delta, 6)} | \`${loss.beforeTop1}\` → \`${loss.beforeTop2}\` | ` +
        `\`${loss.afterTop1}\` → \`${loss.afterTop2}\` | 100% → 100% | ` +
        `${loss.beforeRoute ?? "unknown"} → ${loss.afterRoute ?? "unknown"} |`;
      expect(rawMd).toContain(row);
    }

    for (const needle of [
      "07ad959",
      "9a9f99e",
      "shouldPreserveBalancedPprWeight",
      "0.04",
      "0.16",
      "semantic",
      "W42-A1",
      "W42-A2",
      "ranking-neutral",
    ]) {
      expect(rawMd).toContain(needle);
    }
  });

  test("snapshot compatibility, vector drift and enrichment numbers reconcile", () => {
    const sc = receipt.snapshotCompatibility;
    const vd = receipt.vectorDrift;
    expect(sc.matchedPairs).toBe(28);
    expect(sc.compatiblePairs).toBe(28);
    expect(sc.identicalEvidenceCorpusPairs).toBe(28);
    expect(sc.evidenceCorpusSha256Matches).toBe("28/28");
    expect(sc.additiveSchemaOnly).toBe(true);
    expect(sc.removedTables).toEqual([]);
    expect(sc.removedColumns).toEqual([]);
    expect(sc.columnTypeChanges).toEqual([]);
    expect(sc.evidenceContentHashMismatches).toBe(0);
    expect(sc.crosslingual.splitHash).toBe(
      must(receipt.splitHashes.suites.find((s) => s.suite === "crosslingual_semantic"), "crosslingual split")
        .before?.slice(0, 12) ?? null,
    );
    expect(sc.crosslingual.evidenceRows).toBe(45);
    expect(sc.crosslingual.evidenceFingerprintBefore).toBe(sc.crosslingual.evidenceFingerprintAfter);

    const tierD = must(
      tierReceipt.tiers.find((tier) => tier.tier === "D"),
      "tier D canonical",
    );
    expect(sc.graphGrowth.beliefs.after).toBe(tierD.graph.beliefs);
    expect(sc.graphGrowth.evidenceLinks.after).toBe(tierD.graph.evidenceLinks);
    expect(sc.graphGrowth.beliefs.before).toBe(6465);
    expect(sc.graphGrowth.beliefs.after).toBe(8924);
    expect(sc.graphGrowth.evidenceLinks.before).toBe(5514);
    expect(sc.graphGrowth.evidenceLinks.after).toBe(12492);
    expect(sc.crosslingual.tierDSnapshot.beliefs).toEqual({ before: 61, after: 51, delta: -10 });

    for (const row of [
      `| Matched snapshot pairs | ${sc.matchedPairs} |`,
      `| Compatible for query replay | ${sc.compatiblePairs}/${sc.matchedPairs} |`,
      `| Identical evidence corpus SHA-256 | ${sc.evidenceCorpusSha256Matches} |`,
      `| Additive schema only | ${sc.additiveSchemaOnly ? "yes" : "no"} |`,
      `| Beliefs | ${fmtInt(sc.graphGrowth.beliefs.before)} | ${fmtInt(sc.graphGrowth.beliefs.after)} | ${signed(sc.graphGrowth.beliefs.delta, 0)} |`,
      `| Evidence links | ${fmtInt(sc.graphGrowth.evidenceLinks.before)} | ${fmtInt(sc.graphGrowth.evidenceLinks.after)} | ${signed(sc.graphGrowth.evidenceLinks.delta, 0)} |`,
    ]) {
      expect(rawMd).toContain(row);
    }
    expect(rawMd).toContain("6,465");
    expect(rawMd).toContain("8,924");
    expect(rawMd).toContain("5,514");
    expect(rawMd).toContain("12,492");

    expect(vd.evidenceRows).toBe(45);
    expect(vd.commonVectors).toBe(45);
    expect(vd.byteIdenticalRows).toBe(38);
    expect(vd.driftedRows).toBe(7);
    expect(vd.cosineRange).toEqual([0.99988, 0.999925]);
    expect(vd.evidenceContentHashMismatches).toBe(0);
    expect(vd.driftedEvidenceIds.length).toBe(7);
    for (const row of [
      `| Evidence rows compared | ${vd.evidenceRows} |`,
      `| Byte-identical vectors | ${vd.byteIdenticalRows}/${vd.evidenceRows} |`,
      `| Drifted vectors | ${vd.driftedRows}/${vd.evidenceRows} |`,
      `| Cosine range of drifted vectors | ${vd.cosineRange[0]}–${vd.cosineRange[1]} |`,
      `| Evidence content-hash mismatches | ${vd.evidenceContentHashMismatches} |`,
    ]) {
      expect(rawMd).toContain(row);
    }
  });

  test("known limitations reconcile with tier-comparison.json and appear in Markdown", () => {
    const byId = new Map(receipt.knownLimitations.map((entry) => [entry.id, entry]));
    const tierD = must(
      tierReceipt.tiers.find((tier) => tier.tier === "D"),
      "tier D canonical",
    );
    const tierC = must(
      tierReceipt.tiers.find((tier) => tier.tier === "C"),
      "tier C canonical",
    );
    const multihopD = must(
      tierD.suites.find((suite) => suite.suite === "multihop_hidden_bridge"),
      "multihop suite",
    );
    const crossD = must(
      tierD.suites.find((suite) => suite.suite === "crosslingual_semantic"),
      "crosslingual D suite",
    );
    const crossC = must(
      tierC.suites.find((suite) => suite.suite === "crosslingual_semantic"),
      "crosslingual C suite",
    );

    const multihop = must(byId.get("multihop_hidden_bridge"), "limitation multihop_hidden_bridge");
    expect(multihop.value).toBeCloseTo(multihopD.score, 6);
    expect(multihop.rounded).toBeCloseTo(0.664, 3);
    expect(multihop.value?.toFixed(4)).toBe("0.6639");

    const fourHop = must(byId.get("multihop_4hop"), "limitation multihop_4hop");
    const hop4 = must(multihopD.byHopDepth?.["4hop"], "4hop breakdown");
    expect(fourHop.value).toBeCloseTo(hop4.score, 6);
    expect(fourHop.rounded).toBeCloseTo(0.557, 3);
    expect(fourHop.value?.toFixed(4)).toBe("0.5568");

    const cross = must(byId.get("crosslingual_regression"), "limitation crosslingual_regression");
    expect(cross.before).toBeCloseTo(0.975395, 6);
    expect(cross.afterTierD).toBeCloseTo(crossD.score, 6);
    expect(cross.afterTierC).toBeCloseTo(crossC.score, 6);
    expect(cross.afterTierD?.toFixed(3)).toBe("0.926");
    expect(cross.afterTierC?.toFixed(3)).toBe("0.938");

    const latency = must(byId.get("tier_d_p95_latency"), "limitation tier_d_p95_latency");
    expect(latency.p95Ms).toBeCloseTo(tierD.queryLatency.p95Ms, 6);
    expect(latency.p95Seconds).toBe(10.5);

    const chunks = must(byId.get("tier_d_failed_chunks"), "limitation tier_d_failed_chunks");
    expect(chunks.failedChunks).toBe(tierD.enrichment.failedChunks);
    expect(chunks.totalChunks).toBe(tierD.enrichment.totalChunks);
    expect(chunks.failedChunks).toBe(1);
    expect(chunks.totalChunks).toBe(1776);
    expect(chunks.graphComplete).toBe(tierD.enrichment.graphComplete);

    const rows = [
      `| \`multihop_hidden_bridge\` | Tier D primary score \`${fmt(multihop.value ?? 0)}\` (≈ ${fmt(multihop.rounded ?? 0, 3)}) |`,
      `| \`multihop_4hop\` | Tier D 4-hop score \`${fmt(fourHop.value ?? 0)}\` (≈ ${fmt(fourHop.rounded ?? 0, 3)}) |`,
      `| \`crosslingual_regression\` | \`crosslingual_semantic\` ${fmt(cross.before ?? 0, 3)} → ${fmt(cross.afterTierD ?? 0, 3)} (Tier D) / ${fmt(cross.afterTierC ?? 0, 3)} (Tier C) |`,
      `| \`tier_d_p95_latency\` | Tier D query p95 \`${fmt(latency.p95Seconds ?? 0, 2)} s\` (${fmt(latency.p95Ms ?? 0, 1)} ms) |`,
      `| \`tier_d_failed_chunks\` | \`${String(chunks.failedChunks)}\` failed chunk out of \`${fmtInt(chunks.totalChunks ?? 0)}\` (\`graphComplete\` ${String(chunks.graphComplete)}) |`,
    ];
    for (const row of rows) {
      expect(rawMd).toContain(row);
    }
    for (const needle of ["0.664", "0.557", "0.975", "0.926", "10.50 s", "1,776"]) {
      expect(rawMd).toContain(needle);
    }
    expect(receipt.nextWaveAblation.recommendation.toLowerCase()).toContain("wave 45");
    expect(rawMd.toLowerCase()).toContain("freezing the wave 45 contracts");
  });
});
