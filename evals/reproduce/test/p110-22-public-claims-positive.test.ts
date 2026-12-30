/**
 * Wave 110 p110-22 positive control — independent public-claims parity.
 *
 * Exercises evals/reproduce/src/p110-public-claims.ts against the live
 * repository docs, OpenAPI, portal manifest and named measured receipts.
 * Every current structured score is independently re-read from the receipt in
 * strict displayed-precision form; every historical row/section is required to
 * carry an explicit historical label.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  P110_PUBLIC_CLAIMS_SCHEMA,
  formatPublicClaimsReport,
  parseP110MarkdownTables,
  verifyPublicClaims,
} from "../src/p110-public-claims.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../..");

const GUIDE_PATH = "apps/docs/pages/guides/models-and-tiers.mdx";
const AUTHORED_PATH = "apps/docs/pages/benchmarks/authored.mdx";
const TIER_RECEIPT_PATH = "evals/tier-ladder/results/tier-comparison.json";
const LIVE_RECEIPT_PATH = "evals/live-benchmark/results/live-4model-report.json";
const RECONCILIATION_PATH =
  "evals/tier-ladder/results/reconciliation-2026-12-11-vs-17.json";
const CONFORMANCE_PATH = "evals/conformance/results/conformance-report.json";
const V1_PATH = "evals/v1-comparison/results.json";
const OPENAPI_PATH = "apps/docs/apis/openapi.yaml";
const MANIFEST_PATH = "apps/skills-portal/public/index.json";
const CORTEX_SKILL_PATH = "apps/skills-portal/public/cortex/SKILL.md";
const ROOT_SKILL_PATH = "apps/skills-portal/public/SKILL.md";

function readText(relativePath: string): string {
  return readFileSync(join(REPO_ROOT, relativePath), "utf8");
}

function readJson<T>(relativePath: string): T {
  return JSON.parse(readText(relativePath)) as T;
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

interface TierSuite {
  suite: string;
  score: number;
  queries: number;
  documents: number;
  metrics: Record<string, number>;
  byHopDepth?: Record<string, { score: number; allSupport5: number }>;
  bySynthesisType?: Record<string, { score: number; nonRedundancy8: number }>;
}

interface TierRecord {
  tier: "A" | "B" | "C" | "D";
  macroComposite: number;
  allSuitesComposite: number;
  deltaVsTierA: number;
  ingestMs: number;
  enrichMs: number;
  forbiddenHits: number;
  queryLatency: { p50Ms: number; p95Ms: number };
  suites: TierSuite[];
  graph: Record<string, number>;
  usage: Record<string, number>;
  multihopBlock: { score: number; deltaVsC: number; ratioVsC: number };
  routerStats?: {
    routedFast: number;
    escalated: number;
    escalationRate: number;
    fastP50Ms: number;
    matchedFastCP50Ms?: number;
    fastVsMatchedCRatio?: number;
    escalatedP50Ms: number;
    escalatedP95Ms: number;
    abstentions: number;
  };
  pairedVsC?: {
    wins: number;
    losses: number;
    ties: number;
    signTestP: number;
    bySuite: Array<{
      suite: string;
      wins: number;
      losses: number;
      ties: number;
      signTestP: number;
    }>;
  };
}

interface TierReceipt {
  schema: string;
  executedAt: string;
  scale: string;
  mock: boolean;
  suites: Array<{
    id: string;
    primaryMetric: string;
    queries: number;
    documents: number;
  }>;
  cache: { vectors: number; embedTexts: number; embedCacheHits: number };
  tiers: TierRecord[];
}

interface LiveArm {
  id: string;
  total: number;
  passed: number;
  passRate: number;
  passCi95: [number, number];
  retrieval: {
    recallAtK: number;
    mrrAtK: number;
    ndcgAtK: number;
  };
  safety: {
    forbiddenHitRate: number;
    poisonedTrusted: number;
    contradictionFlagRate: number;
    abstentionAccuracy: number;
  };
}

interface LiveComparison {
  id: string;
  before: string;
  after: string;
  delta: number;
  fixed: number;
  broken: number;
  ci95Delta: [number, number];
  signTestP: number;
  verdict: string;
}

interface LiveReceipt {
  arms: LiveArm[];
  comparisons: LiveComparison[];
}

interface ReconciliationReceipt {
  schema: string;
  canonicalRun: {
    canonicalCommit: string;
    releaseTag: string;
    executedAt: string;
  };
  knownLimitations: Array<{ description?: string; before?: number }>;
}

interface ConformanceReceipt {
  conformance: {
    totals: {
      tests: number;
      passed: number;
      positiveControls: number;
      positiveControlsPassed: number;
    };
  };
}

interface V1Receipt {
  beirStandardClosure: {
    slice: { queries: number; documents: number };
    v1: { metrics: { ndcg10: number } };
    v2: {
      tiers: Record<string, { metrics: { ndcg10: number }; composite: number }>;
    };
    deltaVsV1Search: Record<string, { ndcg10Points: number }>;
  };
}

interface ManifestFile {
  path: string;
  sha256: string;
  bytes: number;
}

interface ManifestSkill {
  slug: string;
  version: string;
  files?: ManifestFile[];
}

interface PortalManifest {
  manifest_version: number;
  root: {
    version: string;
    path: string;
    sha256: string;
    bytes: number;
  };
  skills: ManifestSkill[];
}

interface ParsedTable {
  heading: string;
  header: string[];
  rows: Array<{ cells: string[]; line: number }>;
  line: number;
}

const SUITE_IDS = [
  "musique_2wiki",
  "beir_scifact",
  "longmemeval",
  "crosslingual_semantic",
  "graphrag_governance",
  "multihop_hidden_bridge",
  "crossdoc_synthesis",
] as const;

const TIER_LETTERS = ["A", "B", "C", "D"] as const;

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/u, "")
    .replace(/\|$/u, "")
    .split("|")
    .map((cell) => cell.trim());
}

function cleanCell(cell: string | undefined): string {
  return (cell ?? "").replace(/\*\*/gu, "").replace(/`/gu, "").trim();
}

function parseMarkdownTables(source: string): ParsedTable[] {
  const lines = source.split(/\r?\n/u);
  const tables: ParsedTable[] = [];
  let heading = "";
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const headingMatch = /^\s*#{1,6}\s+(.*)$/u.exec(line);
    if (headingMatch) {
      heading = (headingMatch[1] ?? "").replace(/\s+#+\s*$/u, "").trim();
      continue;
    }
    if (!/^\s*\|/u.test(line)) continue;
    const separator = lines[index + 1] ?? "";
    if (!/^\s*\|[\s:|-]+\|\s*$/u.test(separator)) continue;
    const header = splitTableRow(line);
    const rows: Array<{ cells: string[]; line: number }> = [];
    let rowIndex = index + 2;
    for (; rowIndex < lines.length; rowIndex += 1) {
      if (!/^\s*\|/u.test(lines[rowIndex] ?? "")) break;
      rows.push({
        cells: splitTableRow(lines[rowIndex] ?? ""),
        line: rowIndex + 1,
      });
    }
    tables.push({ heading, header, rows, line: index + 1 });
    index = rowIndex - 1;
  }
  return tables;
}

function firstNumber(cell: string | undefined): number {
  const normalized = cleanCell(cell).replace(/−/gu, "-");
  const match = /[-+]?\d[\d,]*(?:\.\d+)?/u.exec(normalized);
  if (!match) throw new Error(`no number in cell: ${cell ?? ""}`);
  const value = Number(match[0].replace(/,/gu, ""));
  if (!Number.isFinite(value)) throw new Error(`non-finite number in cell: ${cell ?? ""}`);
  return value;
}

function tierLetter(cell: string | undefined): string | undefined {
  const raw = cell ?? "";
  const bold = /\*\*([ABCD])\*\*/u.exec(raw);
  if (bold) return bold[1];
  const plain = /^([ABCD])\b/u.exec(cleanCell(raw));
  return plain ? plain[1] : undefined;
}

function findTable(
  tables: readonly ParsedTable[],
  predicate: (table: ParsedTable) => boolean,
): ParsedTable {
  const table = tables.find(predicate);
  if (!table) throw new Error("expected markdown table not found");
  return table;
}

function tierRow(table: ParsedTable, letter: string) {
  const row = table.rows.find((candidate) => tierLetter(candidate.cells[0]) === letter);
  if (!row) throw new Error(`missing tier ${letter} row in table under ${table.heading}`);
  return row;
}

function headerIndex(
  table: ParsedTable,
  predicate: (cleaned: string) => boolean,
): number {
  const index = table.header.findIndex((cell) =>
    predicate(cleanCell(cell).toLowerCase()),
  );
  if (index < 0) throw new Error(`missing column in table under ${table.heading}`);
  return index;
}

function tierByLetter(receipt: TierReceipt, letter: string): TierRecord {
  const tier = receipt.tiers.find((candidate) => candidate.tier === letter);
  if (!tier) throw new Error(`missing tier ${letter} in receipt`);
  return tier;
}

function suiteById(tier: TierRecord, suiteId: string): TierSuite {
  const suite = tier.suites.find((candidate) => candidate.suite === suiteId);
  if (!suite) throw new Error(`missing suite ${suiteId} in tier ${tier.tier}`);
  return suite;
}

describe("p110-22 public claims positive control", () => {
  test("module live strict audit passes and reports historical rows", () => {
    const result = verifyPublicClaims(REPO_ROOT, { strict: true });

    expect(P110_PUBLIC_CLAIMS_SCHEMA).toBe("cortex/p110-public-claims@1");
    expect(result.schema).toBe(P110_PUBLIC_CLAIMS_SCHEMA);
    expect(result.strict).toBe(true);
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.failedClaims).toEqual([]);
    expect(result.checkedClaims).toBeGreaterThan(0);
    expect(result.passedClaims).toBe(result.checkedClaims);
    expect(result.receiptsConsistent).toBe(true);
    expect(result.reasons).toEqual([]);

    expect(result.receipts.length).toBeGreaterThanOrEqual(5);
    for (const receipt of result.receipts) {
      expect(receipt.sha256).toMatch(/^[0-9a-f]{64}$/u);
      expect(receipt.bytes).toBeGreaterThan(0);
    }

    expect(result.historicalClaims.length).toBeGreaterThan(0);
    for (const claim of result.historicalClaims) {
      expect(claim.kind).toBe("historical");
      expect(claim.status).toBe("pass");
    }

    expect(result.sourceDerivedClaims.length).toBeGreaterThan(0);
    for (const claim of result.sourceDerivedClaims) {
      expect(claim.kind).toBe("source_derived");
      expect(claim.status).toBe("pass");
    }

    expect(result.openapi.passed).toBe(true);
    expect(result.openapi.missing).toEqual([]);
    expect(result.openapi.citedRoutes.length).toBeGreaterThan(0);
    for (const route of result.openapi.citedRoutes) {
      expect(route.present).toBe(true);
    }

    expect(result.manifest.passed).toBe(true);
    expect(result.manifest.versionAgreement).toBe(true);
    expect(result.manifest.mismatches).toEqual([]);
    expect(result.manifest.manifestVersion).toBe(2);
    expect(result.manifest.rootVersion).toBe("2.3.6");
    expect(result.manifest.cortexVersion).toBe("2.3.6");
    expect(result.manifest.checkedFiles).toBeGreaterThan(0);

    const report = formatPublicClaimsReport(result);
    expect(typeof report).toBe("string");
    expect(report.length).toBeGreaterThan(0);
    expect(report).toMatch(/pass/iu);
  });

  test("module markdown table parser preserves row line numbers", () => {
    const guideSource = readText(GUIDE_PATH);
    const moduleTables = parseP110MarkdownTables(guideSource);
    expect(Array.isArray(moduleTables)).toBe(true);
    expect(moduleTables.length).toBeGreaterThan(5);

    const headline = moduleTables.find(
      (table) =>
        table.header.some((cell) => /5-core/iu.test(cell)) &&
        table.header.some((cell) => /all.?suite/iu.test(cell)),
    );
    expect(headline).toBeDefined();
    const dRow = headline?.rows.find((row) => tierLetter(row.cells[0]) === "D");
    expect(dRow).toBeDefined();
    const guideLines = guideSource.split(/\r?\n/u);
    expect(guideLines[(dRow?.line ?? 0) - 1]).toContain("| **D** ");
  });

  test("named receipts are internally consistent measured artifacts", () => {
    const tierReceipt = readJson<TierReceipt>(TIER_RECEIPT_PATH);
    const liveReceipt = readJson<LiveReceipt>(LIVE_RECEIPT_PATH);
    const reconciliation = readJson<ReconciliationReceipt>(RECONCILIATION_PATH);
    const conformance = readJson<ConformanceReceipt>(CONFORMANCE_PATH);
    const v1 = readJson<V1Receipt>(V1_PATH);

    expect(tierReceipt.schema).toBe("cortex-tier-ladder/1");
    expect(tierReceipt.mock).toBe(false);
    expect(tierReceipt.scale).toBe("standard");
    expect(tierReceipt.executedAt).toBe("2026-12-17T14:38:09.932Z");
    expect(tierReceipt.tiers.map((tier) => tier.tier)).toEqual([...TIER_LETTERS]);
    expect(tierReceipt.suites.map((suite) => suite.id)).toEqual([...SUITE_IDS]);
    for (const tier of tierReceipt.tiers) {
      expect(tier.forbiddenHits).toBe(0);
      expect(tier.usage["providerErrors"]).toBe(0);
      expect(tier.suites.map((suite) => suite.suite)).toEqual([...SUITE_IDS]);
    }

    expect(liveReceipt.arms.map((arm) => arm.id)).toEqual([
      "naive-flat",
      "cortex-v2-local",
      "cortex-v2-full-4model",
    ]);
    for (const arm of liveReceipt.arms) {
      expect(arm.total).toBe(60);
      expect(arm.passed).toBeLessThanOrEqual(arm.total);
      expect(arm.passRate).toBeCloseTo(arm.passed / arm.total, 5);
    }
    expect(liveReceipt.comparisons).toHaveLength(3);

    expect(reconciliation.schema).toBe("cortex/reconciliation-receipt@1");
    expect(reconciliation.canonicalRun.releaseTag).toBe("v2.0.1");
    expect(reconciliation.canonicalRun.canonicalCommit).toBe("d2bcf9f");
    expect(reconciliation.canonicalRun.executedAt).toBe(
      "2026-12-17T14:38:09.932Z",
    );

    expect(conformance.conformance.totals.tests).toBe(41);
    expect(conformance.conformance.totals.passed).toBe(41);
    expect(conformance.conformance.totals.positiveControls).toBe(41);
    expect(conformance.conformance.totals.positiveControlsPassed).toBe(41);

    const closure = v1.beirStandardClosure;
    expect(closure.slice.queries).toBe(60);
    expect(closure.slice.documents).toBe(477);
    expect(Number((closure.v1.metrics.ndcg10 * 100).toFixed(2))).toBe(82.8);
    expect(Number(((closure.v2.tiers["C"]?.metrics.ndcg10 ?? 0) * 100).toFixed(2))).toBe(
      86.34,
    );
    expect(Number(((closure.v2.tiers["D"]?.metrics.ndcg10 ?? 0) * 100).toFixed(2))).toBe(
      92.15,
    );
  });

  test("current guide tables and prose scores strictly match tier receipt", () => {
    const receipt = readJson<TierReceipt>(TIER_RECEIPT_PATH);
    const guideSource = readText(GUIDE_PATH);
    const guideCompact = guideSource.replace(/\s+/gu, " ");
    const tables = parseMarkdownTables(guideSource);

    // Headline matrix: every numeric cell equals the receipt at display precision.
    const headline = findTable(
      tables,
      (table) =>
        table.header.some((cell) => /5-core/iu.test(cell)) &&
        table.header.some((cell) => /all.?suite/iu.test(cell)),
    );
    const fiveIdx = headerIndex(headline, (cell) => /5-core/iu.test(cell));
    const allIdx = headerIndex(headline, (cell) => /all.?suite/iu.test(cell));
    const deltaIdx = headerIndex(headline, (cell) => /Δ|delta/iu.test(cell));
    const ingestIdx = headerIndex(headline, (cell) => /^ingest$/iu.test(cell));
    const enrichIdx = headerIndex(headline, (cell) => /^enrich$/iu.test(cell));
    const latencyIdx = headerIndex(
      headline,
      (cell) => /p50/iu.test(cell) && /p95/iu.test(cell),
    );
    const forbiddenIdx = headerIndex(headline, (cell) => /forbidden/iu.test(cell));

    for (const letter of TIER_LETTERS) {
      const row = tierRow(headline, letter);
      const tier = tierByLetter(receipt, letter);
      expect(cleanCell(row.cells[fiveIdx])).toBe(
        tier.macroComposite.toFixed(2),
      );
      expect(cleanCell(row.cells[allIdx])).toBe(
        tier.allSuitesComposite.toFixed(2),
      );
      expect(firstNumber(row.cells[deltaIdx])).toBe(
        Number(tier.deltaVsTierA.toFixed(2)),
      );
      expect(firstNumber(row.cells[ingestIdx])).toBe(Math.round(tier.ingestMs));
      expect(firstNumber(row.cells[enrichIdx])).toBe(Math.round(tier.enrichMs));
      const latencyMatch = /([\d.]+)\s*\/\s*([\d.]+)\s*ms/u.exec(
        cleanCell(row.cells[latencyIdx]),
      );
      expect(latencyMatch).not.toBeNull();
      expect(Number(latencyMatch?.[1])).toBe(
        Number(tier.queryLatency.p50Ms.toFixed(1)),
      );
      expect(Number(latencyMatch?.[2])).toBe(
        Number(tier.queryLatency.p95Ms.toFixed(1)),
      );
      expect(firstNumber(row.cells[forbiddenIdx])).toBe(tier.forbiddenHits);
    }

    // Per-suite primary score table: exact three-decimal strings.
    const suiteTable = findTable(
      tables,
      (table) =>
        table.header.some((cell) => /musique_2wiki/iu.test(cell)) &&
        table.header.some((cell) => /crossdoc_synthesis/iu.test(cell)),
    );
    for (const letter of TIER_LETTERS) {
      const row = tierRow(suiteTable, letter);
      const tier = tierByLetter(receipt, letter);
      for (const suiteId of SUITE_IDS) {
        const column = suiteTable.header.findIndex(
          (cell) => cleanCell(cell) === suiteId,
        );
        expect(column).toBeGreaterThanOrEqual(0);
        expect(cleanCell(row.cells[column])).toBe(
          suiteById(tier, suiteId).score.toFixed(3),
        );
      }
    }

    // Multi-hop separation block table.
    const blockTable = findTable(tables, (table) =>
      table.header.some((cell) => /block composite/iu.test(cell)),
    );
    const blockScoreIdx = headerIndex(blockTable, (cell) =>
      /block composite/iu.test(cell),
    );
    const blockDeltaIdx = headerIndex(blockTable, (cell) => /Δ vs C/iu.test(cell));
    const blockRatioIdx = headerIndex(blockTable, (cell) => /ratio/iu.test(cell));
    for (const letter of TIER_LETTERS) {
      const row = tierRow(blockTable, letter);
      const tier = tierByLetter(receipt, letter);
      expect(firstNumber(row.cells[blockScoreIdx])).toBe(
        Number(tier.multihopBlock.score.toFixed(2)),
      );
      expect(firstNumber(row.cells[blockDeltaIdx])).toBe(
        Number(tier.multihopBlock.deltaVsC.toFixed(2)),
      );
      expect(firstNumber(row.cells[blockRatioIdx])).toBe(
        Number(tier.multihopBlock.ratioVsC.toFixed(3)),
      );
    }

    // Synthesis-type breakdown table (Tier C and D).
    const synthesisTable = findTable(
      tables,
      (table) =>
        table.header.some((cell) => /comparative/iu.test(cell)) &&
        table.header.some((cell) => /causal chain/iu.test(cell)),
    );
    const synthesisColumns: Array<[string, string]> = [
      ["comparative", "comparative"],
      ["causal_chain", "causal chain"],
      ["thematic_overview", "thematic overview"],
      ["temporal_evolution", "temporal evolution"],
    ];
    for (const letter of ["C", "D"] as const) {
      const row = tierRow(synthesisTable, letter);
      const tier = tierByLetter(receipt, letter);
      const byType = suiteById(tier, "crossdoc_synthesis").bySynthesisType;
      expect(byType).toBeDefined();
      for (const [key, label] of synthesisColumns) {
        const column = headerIndex(synthesisTable, (cell) =>
          cell.includes(label.toLowerCase()),
        );
        const value = byType?.[key]?.score;
        expect(value).toBeDefined();
        expect(cleanCell(row.cells[column])).toBe(Number(value).toFixed(3));
      }
    }

    // Per-hop-depth separation table.
    const hopTable = findTable(tables, (table) =>
      table.header.some((cell) => /3-hop/iu.test(cell)),
    );
    const hopColumns = {
      mh3: headerIndex(
        hopTable,
        (cell) => /3-hop/iu.test(cell) && /multihop_hidden_bridge/iu.test(cell),
      ),
      mh4: headerIndex(
        hopTable,
        (cell) => /4-hop/iu.test(cell) && /multihop_hidden_bridge/iu.test(cell),
      ),
      mu2: headerIndex(
        hopTable,
        (cell) => /musique_2wiki/iu.test(cell) && /2-hop/iu.test(cell),
      ),
      mu4: headerIndex(
        hopTable,
        (cell) => /musique_2wiki/iu.test(cell) && /4-hop/iu.test(cell),
      ),
    };
    for (const letter of TIER_LETTERS) {
      const row = tierRow(hopTable, letter);
      const tier = tierByLetter(receipt, letter);
      const mh = suiteById(tier, "multihop_hidden_bridge").byHopDepth;
      const mu = suiteById(tier, "musique_2wiki").byHopDepth;
      expect(mh).toBeDefined();
      expect(mu).toBeDefined();
      expect(firstNumber(row.cells[hopColumns.mh3])).toBe(
        Number((mh?.["3hop"]?.score ?? Number.NaN).toFixed(3)),
      );
      expect(firstNumber(row.cells[hopColumns.mh4])).toBe(
        Number((mh?.["4hop"]?.score ?? Number.NaN).toFixed(3)),
      );
      expect(firstNumber(row.cells[hopColumns.mu2])).toBe(
        Number((mu?.["2hop"]?.score ?? Number.NaN).toFixed(3)),
      );
      expect(firstNumber(row.cells[hopColumns.mu4])).toBe(
        Number((mu?.["4hop"]?.score ?? Number.NaN).toFixed(3)),
      );
    }

    // Enriched graph richness table.
    const richnessTable = findTable(
      tables,
      (table) =>
        table.header.some((cell) => /^entities$/iu.test(cleanCell(cell))) &&
        table.header.some((cell) => /claim facets/iu.test(cell)),
    );
    const graphColumns: Array<[string, string]> = [
      ["entities", "entities"],
      ["typed entities", "typedEntities"],
      ["relations", "relations"],
      ["typed relations", "typedRelations"],
      ["beliefs", "beliefs"],
      ["community summaries", "communitySummaries"],
      ["subject mentions", "subjectMentions"],
      ["semantic-gain edges", "semanticGainEdges"],
      ["evidence links", "evidenceLinks"],
      ["claim facets", "claimFacets"],
    ];
    for (const letter of TIER_LETTERS) {
      const row = tierRow(richnessTable, letter);
      const tier = tierByLetter(receipt, letter);
      for (const [label, key] of graphColumns) {
        const column = headerIndex(
          richnessTable,
          (cell) => cell === label,
        );
        expect(firstNumber(row.cells[column] ?? "")).toBe(Number(tier.graph[key]));
      }
    }

    // Router table: current A and D rows.
    const routerTable = findTable(
      tables,
      (table) =>
        table.header.some((cell) => /routed fast/iu.test(cell)) &&
        table.header.some((cell) => /escalated/iu.test(cell)),
    );
    const routerCols = {
      routedFast: headerIndex(routerTable, (cell) => cell === "routed fast"),
      escalated: headerIndex(routerTable, (cell) => cell === "escalated"),
      rate: headerIndex(routerTable, (cell) => cell === "escalation rate"),
      fastP50: headerIndex(routerTable, (cell) => cell === "fast p50"),
      matchedC: headerIndex(routerTable, (cell) => cell === "matched c p50"),
      ratio: headerIndex(routerTable, (cell) => cell === "fast / c"),
      escP50: headerIndex(routerTable, (cell) => cell === "escalated p50"),
      escP95: headerIndex(routerTable, (cell) => cell === "escalated p95"),
      abstentions: headerIndex(routerTable, (cell) => cell === "abstentions"),
    };
    const routerA = tierRow(routerTable, "A");
    const routerD = tierRow(routerTable, "D");
    const routerStatsA = tierByLetter(receipt, "A").routerStats;
    const routerStatsD = tierByLetter(receipt, "D").routerStats;
    expect(routerStatsA).toBeDefined();
    expect(routerStatsD).toBeDefined();
    expect(firstNumber(routerA.cells[routerCols.routedFast] ?? "")).toBe(
      Number(routerStatsA?.routedFast ?? NaN),
    );
    expect(firstNumber(routerA.cells[routerCols.escalated] ?? "")).toBe(
      Number(routerStatsA?.escalated ?? NaN),
    );
    expect(firstNumber(routerA.cells[routerCols.abstentions] ?? "")).toBe(
      Number(routerStatsA?.abstentions ?? NaN),
    );
    expect(firstNumber(routerD.cells[routerCols.routedFast] ?? "")).toBe(
      Number(routerStatsD?.routedFast ?? NaN),
    );
    expect(firstNumber(routerD.cells[routerCols.escalated] ?? "")).toBe(
      Number(routerStatsD?.escalated ?? NaN),
    );
    expect(firstNumber(routerD.cells[routerCols.rate] ?? "")).toBe(
      Number(((routerStatsD?.escalationRate ?? Number.NaN) * 100).toFixed(1)),
    );
    expect(firstNumber(routerD.cells[routerCols.fastP50] ?? "")).toBe(
      Number((routerStatsD?.fastP50Ms ?? Number.NaN).toFixed(1)),
    );
    expect(firstNumber(routerD.cells[routerCols.matchedC] ?? "")).toBe(
      Number((routerStatsD?.matchedFastCP50Ms ?? Number.NaN).toFixed(1)),
    );
    expect(firstNumber(routerD.cells[routerCols.ratio] ?? "")).toBe(
      Number((routerStatsD?.fastVsMatchedCRatio ?? Number.NaN).toFixed(3)),
    );
    expect(firstNumber(routerD.cells[routerCols.escP50] ?? "")).toBe(
      Number((routerStatsD?.escalatedP50Ms ?? Number.NaN).toFixed(1)),
    );
    expect(firstNumber(routerD.cells[routerCols.escP95] ?? "")).toBe(
      Number((routerStatsD?.escalatedP95Ms ?? Number.NaN).toFixed(1)),
    );
    expect(firstNumber(routerD.cells[routerCols.abstentions] ?? "")).toBe(
      Number(routerStatsD?.abstentions ?? NaN),
    );

    // Early Tier A/B latency prose matches receipt rounded values.
    const tierA = tierByLetter(receipt, "A").queryLatency;
    const tierB = tierByLetter(receipt, "B").queryLatency;
    expect(guideCompact).toContain(
      `p50 \`${tierA.p50Ms.toFixed(1)} ms\` / p95 \`${tierA.p95Ms.toFixed(1)} ms\``,
    );
    expect(guideCompact).toContain(
      `query p50 \`${tierA.p50Ms.toFixed(1)} → ${tierB.p50Ms.toFixed(1)} ms\` and p95 \`${tierA.p95Ms.toFixed(1)} → ${tierB.p95Ms.toFixed(1)} ms\``,
    );

    // Single-hop parity bullets (current scores; all seven suites).
    const singleHopStart = guideSource.indexOf("### Single-hop parity");
    const singleHopEnd = guideSource.indexOf(
      "### The query-adaptive confidence router",
    );
    expect(singleHopStart).toBeGreaterThan(-1);
    expect(singleHopEnd).toBeGreaterThan(singleHopStart);
    const singleHop = guideSource.slice(singleHopStart, singleHopEnd);
    const seenSuites = new Set<string>();
    for (const match of singleHop.matchAll(
      /^-\s+`([a-z0-9_]+)`: D `([0-9.]+)` against C `([0-9.]+)`/gmu,
    )) {
      const suiteId = match[1] ?? "";
      const tierD = tierByLetter(receipt, "D");
      const tierC = tierByLetter(receipt, "C");
      expect(SUITE_IDS as readonly string[]).toContain(suiteId);
      expect(match[2]).toBe(suiteById(tierD, suiteId).score.toFixed(3));
      expect(match[3]).toBe(suiteById(tierC, suiteId).score.toFixed(3));
      seenSuites.add(suiteId);
    }
    expect(seenSuites.size).toBe(7);

    const crossLingualLine = singleHop
      .split("\n")
      .find((line) => line.includes("`crosslingual_semantic`:"));
    expect(crossLingualLine).toBeDefined();
    const pairedD = tierByLetter(receipt, "D").pairedVsC;
    const crossPaired = pairedD?.bySuite.find(
      (entry) => entry.suite === "crosslingual_semantic",
    );
    expect(crossPaired).toBeDefined();
    const crossLingualText = cleanCell(crossLingualLine);
    expect(crossLingualText).toContain(
      `${crossPaired?.wins} wins / ${crossPaired?.losses} loss / ${crossPaired?.ties} ties`,
    );
    expect(crossLingualText).toContain(
      `p = ${(crossPaired?.signTestP ?? Number.NaN).toFixed(4)}`,
    );
    const crossMetricsD = suiteById(
      tierByLetter(receipt, "D"),
      "crosslingual_semantic",
    ).metrics;
    expect(crossLingualText).toContain(
      `${((crossMetricsD["recall5"] ?? 0) * 100).toFixed(1)}% Recall@5`,
    );
    expect(crossLingualText).toContain(
      `${((crossMetricsD["mrr10"] ?? 0) * 100).toFixed(1)}% MRR@10`,
    );

    // Historical labels: tau calibration rows and high-signal sections.
    const tauTable = findTable(
      tables,
      (table) =>
        table.header.some((cell) => /τ|tau/iu.test(cell)) &&
        table.header.some((cell) => /5-core composite/iu.test(cell)) &&
        table.header.some((cell) => /escalation rate/iu.test(cell)),
    );
    const tauRows = new Map<number, { text: string; cells: string[]; row: (typeof tauTable.rows)[number] }>();
    for (const row of tauTable.rows) {
      const tau = firstNumber(row.cells[0]);
      tauRows.set(tau, { text: row.cells.join(" | "), cells: row.cells, row });
    }
    const defaultTau = tauRows.get(0.55);
    expect(defaultTau).toBeDefined();
    expect(defaultTau?.text).not.toMatch(/historical/iu);
    expect(firstNumber(defaultTau?.cells[1])).toBe(
      Number(tierByLetter(receipt, "D").macroComposite.toFixed(2)),
    );
    expect(firstNumber(defaultTau?.cells[2])).toBe(
      Number(
        ((tierByLetter(receipt, "D").routerStats?.escalationRate ?? Number.NaN) * 100).toFixed(1),
      ),
    );
    expect(defaultTau?.text).toContain(
      suiteById(tierByLetter(receipt, "D"), "multihop_hidden_bridge").score.toFixed(3),
    );
    expect(defaultTau?.text).toContain(
      tierByLetter(receipt, "D").multihopBlock.score.toFixed(2),
    );
    expect(defaultTau?.text).toContain(
      tierByLetter(receipt, "D").allSuitesComposite.toFixed(2),
    );

    const historicalTauComposites: Record<string, number> = {
      "0.45": 91.19,
      "0.50": 91.60,
      "0.60": 91.14,
      "0.65": 90.91,
    };
    for (const [tauKey, expected] of Object.entries(historicalTauComposites)) {
      const entry = tauRows.get(Number(tauKey));
      expect(entry).toBeDefined();
      expect(entry?.text).toMatch(/historical/iu);
      expect(firstNumber(entry?.cells[1])).toBe(expected);
    }

    const highSignalHeadingLine = guideSource
      .split(/\r?\n/u)
      .find((line) => line.includes("What high-signal retrieval changed"));
    expect(highSignalHeadingLine).toBeDefined();
    expect(highSignalHeadingLine).toMatch(/historical/iu);

    const preAdaptiveIndex = guideSource.indexOf("high-signal receipt made Tier D");
    expect(preAdaptiveIndex).toBeGreaterThan(-1);
    const preAdaptive = guideSource.slice(
      Math.max(0, preAdaptiveIndex - 80),
      preAdaptiveIndex + 220,
    );
    expect(preAdaptive).toMatch(/historical/iu);
    expect(preAdaptive).toContain("+2.19");
    expect(preAdaptive).toContain("2.4x");

    const highSignalStart = guideSource.indexOf(
      "### What high-signal retrieval changed",
    );
    const highSignalEnd = guideSource.indexOf("### Headline matrix");
    expect(highSignalStart).toBeGreaterThan(-1);
    expect(highSignalEnd).toBeGreaterThan(highSignalStart);
    const highSignalSection = guideSource.slice(highSignalStart, highSignalEnd);
    expect(highSignalSection).toMatch(/historical/iu);
    expect(highSignalSection).toContain("60.45 → 68.10");
    expect(highSignalSection).toContain("62.24 → 72.81");
    expect(highSignalSection).toContain("75.04 → 85.85");
    expect(highSignalSection).toContain("76.16 → 88.04");
  });

  test("current authored tables, comparisons and historical labels match receipts", () => {
    const receipt = readJson<TierReceipt>(TIER_RECEIPT_PATH);
    const live = readJson<LiveReceipt>(LIVE_RECEIPT_PATH);
    const reconciliation = readJson<ReconciliationReceipt>(RECONCILIATION_PATH);
    const authoredSource = readText(AUTHORED_PATH);
    const authoredCompact = authoredSource.replace(/\s+/gu, " ");
    const tables = parseMarkdownTables(authoredSource);

    // Canonical identity matches receipt and reconciliation.
    expect(authoredCompact).toContain("v2.0.1");
    expect(authoredCompact).toContain("d2bcf9f");
    expect(authoredCompact).toContain(reconciliation.canonicalRun.executedAt);
    expect(authoredCompact).toContain(receipt.scale);

    // Four authored suites table: queries/doc counts and all tier scores.
    const suiteTable = findTable(
      tables,
      (table) =>
        table.header.some((cell) => /authored suite/iu.test(cell)) &&
        table.header.some((cell) => /tier a/iu.test(cell)) &&
        table.header.some((cell) => /tier d/iu.test(cell)),
    );
    const tierColumns = new Map<string, number>();
    for (const letter of TIER_LETTERS) {
      tierColumns.set(
        letter,
        headerIndex(suiteTable, (cell) => cell === `tier ${letter.toLowerCase()}`),
      );
    }
    const queriesDocsIdx = headerIndex(suiteTable, (cell) =>
      /queries\s*\/\s*documents/iu.test(cell),
    );
    for (const suiteId of SUITE_IDS.slice(3)) {
      const row = suiteTable.rows.find(
        (candidate) => cleanCell(candidate.cells[0]) === suiteId,
      );
      expect(row).toBeDefined();
      if (!row) continue;
      const metadata = receipt.suites.find((suite) => suite.id === suiteId);
      expect(metadata).toBeDefined();
      const qd = cleanCell(row.cells[queriesDocsIdx]).match(/(\d+)\s*\/\s*(\d+)/u);
      expect(qd).not.toBeNull();
      expect(Number(qd?.[1])).toBe(Number(metadata?.queries ?? NaN));
      expect(Number(qd?.[2])).toBe(Number(metadata?.documents ?? NaN));
      for (const letter of TIER_LETTERS) {
        const column = tierColumns.get(letter) ?? -1;
        expect(column).toBeGreaterThanOrEqual(0);
        expect(cleanCell(row.cells[column])).toBe(
          suiteById(tierByLetter(receipt, letter), suiteId).score.toFixed(3),
        );
      }
    }

    // 60-query live benchmark table: every arm cell matches live receipt.
    const liveTable = findTable(
      tables,
      (table) =>
        table.header.some((cell) => /pass rate/iu.test(cell)) &&
        table.header.some((cell) => /Wilson 95% CI/iu.test(cell)),
    );
    const col = {
      pass: headerIndex(liveTable, (cell) => /pass rate/iu.test(cell)),
      ci: headerIndex(liveTable, (cell) => /wilson/iu.test(cell)),
      recall: headerIndex(liveTable, (cell) => /recall@5/iu.test(cell)),
      mrr: headerIndex(liveTable, (cell) => /mrr@5/iu.test(cell)),
      ndcg: headerIndex(liveTable, (cell) => /ndcg@5/iu.test(cell)),
      forbidden: headerIndex(liveTable, (cell) => /forbidden/iu.test(cell)),
      poison: headerIndex(liveTable, (cell) => /poison trusted/iu.test(cell)),
      contradiction: headerIndex(liveTable, (cell) => /contradiction/iu.test(cell)),
      abstentions: headerIndex(liveTable, (cell) => /abstentions/iu.test(cell)),
    };
    const armForRow = (label: string): LiveArm => {
      const cleaned = cleanCell(label).toLowerCase();
      const id = cleaned.includes("naive")
        ? "naive-flat"
        : cleaned.includes("tier 0")
          ? "cortex-v2-local"
          : "cortex-v2-full-4model";
      const arm = live.arms.find((candidate) => candidate.id === id);
      if (!arm) throw new Error(`missing live arm ${id}`);
      return arm;
    };
    expect(liveTable.rows).toHaveLength(3);
    for (const row of liveTable.rows) {
      const arm = armForRow(row.cells[0] ?? "");
      expect(cleanCell(row.cells[col.pass])).toBe(
        `${(arm.passRate * 100).toFixed(1)}% (${arm.passed}/${arm.total})`,
      );
      const ciMatch = /([\d.]+)%\s*[–-]\s*([\d.]+)%/u.exec(
        cleanCell(row.cells[col.ci]),
      );
      expect(ciMatch).not.toBeNull();
      expect(Number(ciMatch?.[1])).toBe(
        Number((arm.passCi95[0] * 100).toFixed(1)),
      );
      expect(Number(ciMatch?.[2])).toBe(
        Number((arm.passCi95[1] * 100).toFixed(1)),
      );
      expect(cleanCell(row.cells[col.recall])).toBe(
        arm.retrieval.recallAtK.toFixed(3),
      );
      expect(cleanCell(row.cells[col.mrr])).toBe(arm.retrieval.mrrAtK.toFixed(3));
      expect(cleanCell(row.cells[col.ndcg])).toBe(
        arm.retrieval.ndcgAtK.toFixed(3),
      );
      expect(cleanCell(row.cells[col.forbidden])).toBe(
        `${(arm.safety.forbiddenHitRate * 100).toFixed(1)}%`,
      );
      expect(firstNumber(row.cells[col.poison])).toBe(
        arm.safety.poisonedTrusted,
      );
      expect(cleanCell(row.cells[col.contradiction])).toBe(
        `${(arm.safety.contradictionFlagRate * 100).toFixed(1)}%`,
      );
      expect(cleanCell(row.cells[col.abstentions])).toBe(
        `${(arm.safety.abstentionAccuracy * 100).toFixed(1)}%`,
      );
    }

    // Paired comparisons table against live comparison records.
    const compareTable = findTable(
      tables,
      (table) =>
        table.header.some((cell) => /comparison/iu.test(cell)) &&
        table.header.some((cell) => /paired bootstrap/iu.test(cell)) &&
        table.header.some((cell) => /sign-test p/iu.test(cell)),
    );
    const ccol = {
      delta: headerIndex(compareTable, (cell) => cell === "Δ" || cell === "δ" || cell === "delta"),
      fixedBroken: headerIndex(compareTable, (cell) => /fixed\s*\/\s*broken/iu.test(cell)),
      ci: headerIndex(compareTable, (cell) => /paired bootstrap/iu.test(cell)),
      p: headerIndex(compareTable, (cell) => /sign-test p/iu.test(cell)),
      verdict: headerIndex(compareTable, (cell) => cell === "verdict"),
    };
    const compareForRow = (label: string): LiveComparison => {
      const cleaned = cleanCell(label).toLowerCase();
      const id =
        cleaned.includes("naive") && cleaned.includes("tier 0")
          ? "compare:naive-flat:cortex-v2-local"
          : cleaned.includes("naive") && cleaned.includes("four-model")
            ? "compare:naive-flat:cortex-v2-full-4model"
            : "compare:cortex-v2-local:cortex-v2-full-4model";
      const comparison = live.comparisons.find((entry) => entry.id === id);
      if (!comparison) throw new Error(`missing comparison ${id}`);
      return comparison;
    };
    expect(compareTable.rows).toHaveLength(3);
    for (const row of compareTable.rows) {
      const comparison = compareForRow(row.cells[0] ?? "");
      const deltaCell = cleanCell(row.cells[ccol.delta]);
      expect(deltaCell).toBe(
        `${comparison.delta >= 0 ? "+" : ""}${(comparison.delta * 100).toFixed(1)}%`,
      );
      expect(cleanCell(row.cells[ccol.fixedBroken])).toBe(
        `${comparison.fixed} / ${comparison.broken}`,
      );
      expect(cleanCell(row.cells[ccol.ci])).toBe(
        `${comparison.ci95Delta[0].toFixed(3)}–${comparison.ci95Delta[1].toFixed(3)}`,
      );
      expect(cleanCell(row.cells[ccol.p])).toBe(
        comparison.signTestP.toFixed(4),
      );
      expect(cleanCell(row.cells[ccol.verdict])).toBe(comparison.verdict);
    }

    // Cross-lingual caveat: historical Dec 11 .975 labeled historical; current
    // D/C scores .926/.938 strictly match the tier receipt.
    const caveatStart = authoredSource.indexOf("stayed at 100% while nDCG@10 moved");
    expect(caveatStart).toBeGreaterThan(-1);
    const caveat = authoredSource.slice(
      Math.max(0, caveatStart - 180),
      caveatStart + 260,
    );
    expect(caveat).toMatch(/historical/iu);
    const historicalBefore = reconciliation.knownLimitations.find(
      (entry) =>
        typeof entry.description === "string" &&
        entry.description.includes("crosslingual_semantic dropped"),
    )?.before;
    expect(historicalBefore).toBeCloseTo(0.975395, 6);
    expect(caveat).toContain(Number(historicalBefore).toFixed(3));
    expect(caveat).toContain(
      suiteById(tierByLetter(receipt, "D"), "crosslingual_semantic").score.toFixed(3),
    );
    expect(caveat).toContain(
      suiteById(tierByLetter(receipt, "C"), "crosslingual_semantic").score.toFixed(3),
    );

    // GraphRAG caveat metrics bound to receipt.
    const governanceD = suiteById(
      tierByLetter(receipt, "D"),
      "graphrag_governance",
    );
    expect(authoredCompact).toContain(
      `${((governanceD.metrics["communitySummaryQuality"] ?? 0) * 100).toFixed(1)}% in the canonical run`,
    );
    for (const letter of ["A", "B", "C"] as const) {
      expect(
        suiteById(tierByLetter(receipt, letter), "graphrag_governance").metrics[
          "communitySummaryQuality"
        ],
      ).toBe(0);
    }

    // Multihop caveat values bound to receipt.
    const multihopD = suiteById(
      tierByLetter(receipt, "D"),
      "multihop_hidden_bridge",
    );
    expect(authoredCompact).toContain(
      `scores ${multihopD.score.toFixed(3)} with ${((multihopD.metrics["allSupport5"] ?? 0) * 100).toFixed(1)}% AllSupport@5`,
    );
    expect(authoredCompact).toContain(
      `subset is harder at ${(multihopD.byHopDepth?.["4hop"]?.score ?? Number.NaN).toFixed(3)} and ${((multihopD.byHopDepth?.["4hop"]?.allSupport5 ?? 0) * 100).toFixed(1)}% AllSupport@5`,
    );

    // Crossdoc caveat values bound to receipt.
    const crossdocD = suiteById(
      tierByLetter(receipt, "D"),
      "crossdoc_synthesis",
    );
    expect(authoredCompact).toContain(
      `scores ${crossdocD.score.toFixed(3)} with ${((crossdocD.metrics["themeCoverage8"] ?? 0) * 100).toFixed(1)}% theme coverage, ${((crossdocD.metrics["evidenceRecall8"] ?? 0) * 100).toFixed(1)}% evidence recall and ${((crossdocD.metrics["redundancy8"] ?? 0) * 100).toFixed(1)}% redundancy`,
    );
  });

  test("OpenAPI, portal manifest and skill versions/hashes agree", () => {
    const openapiSource = readText(OPENAPI_PATH);
    const packageJson = readJson<{ version: string }>("package.json");
    const manifest = readJson<PortalManifest>(MANIFEST_PATH);
    const cortexSkill = readText(CORTEX_SKILL_PATH);
    const rootSkill = readText(ROOT_SKILL_PATH);

    const openapiVersionMatch = /^\s{2}version:\s*([0-9]+\.[0-9]+\.[0-9]+)\s*$/mu.exec(
      openapiSource,
    );
    expect(openapiVersionMatch).not.toBeNull();
    expect(openapiVersionMatch?.[1]).toBe(packageJson.version);

    expect(manifest.manifest_version).toBe(2);
    expect(manifest.root.version).toBe(packageJson.version);
    expect(manifest.root.path).toBe("/SKILL.md");
    expect(manifest.root.sha256).toBe(sha256(rootSkill));
    expect(manifest.root.bytes).toBe(Buffer.byteLength(rootSkill, "utf8"));

    const cortexEntry = manifest.skills.find((skill) => skill.slug === "cortex");
    expect(cortexEntry).toBeDefined();
    expect(cortexEntry?.version).toBe(packageJson.version);
    const cortexFiles = cortexEntry?.files ?? [];
    expect(cortexFiles.length).toBeGreaterThan(0);
    const cortexFile = cortexFiles.find(
      (file) => file.path === "/cortex/SKILL.md",
    );
    expect(cortexFile).toBeDefined();
    expect(cortexFile?.sha256).toBe(sha256(cortexSkill));
    expect(cortexFile?.bytes).toBe(Buffer.byteLength(cortexSkill, "utf8"));

    const frontmatterVersion = /^---[\s\S]*?^version:\s*"([^"]+)"/mu.exec(
      cortexSkill,
    )?.[1];
    expect(frontmatterVersion).toBe(packageJson.version);

    let checkedSkillFiles = 0;
    for (const skill of manifest.skills) {
      for (const file of skill.files ?? []) {
        const relativePath = `apps/skills-portal/public${file.path}`;
        const bytes = readFileSync(join(REPO_ROOT, relativePath));
        expect(bytes.length).toBe(file.bytes);
        expect(sha256(bytes)).toBe(file.sha256);
        checkedSkillFiles += 1;
      }
    }
    expect(checkedSkillFiles).toBeGreaterThan(10);

    // Every cited local guide route resolves to an OpenAPI operation.
    const openapiPaths = new Map<string, Set<string>>();
    let currentPath: string | null = null;
    for (const line of openapiSource.split(/\r?\n/u)) {
      const pathMatch = /^ {2}(\/[^:]+):\s*$/u.exec(line);
      if (pathMatch) {
        currentPath = pathMatch[1] ?? null;
        if (currentPath) openapiPaths.set(currentPath, new Set());
        continue;
      }
      if (!currentPath) continue;
      const methodMatch = /^ {4}(get|post|put|delete|patch):\s*$/u.exec(line);
      if (methodMatch?.[1]) {
        openapiPaths.get(currentPath)?.add(methodMatch[1].toUpperCase());
      }
    }
    for (const [method, path] of [
      ["GET", "/health"],
      ["POST", "/v1/reembed"],
      ["POST", "/v1/reembed/abort"],
      ["POST", "/v1/enrich"],
      ["POST", "/v1/enrich/abort"],
      ["POST", "/v1/vision"],
      ["GET", "/v1/documents"],
      ["GET", "/v1/enrich/status"],
    ] as const) {
      expect(openapiPaths.get(path)?.has(method)).toBe(true);
    }
    expect(openapiPaths.get("/v1/rerank")).toBeUndefined();
  });
});
