#!/usr/bin/env node
/**
 * Cortex v2 receipt-consistency & benchmark-backed skill-parity validator.
 *
 * Zero third-party dependencies, Node 22+, ESM. Offline, read-only.
 *
 *   node apps/docs/scripts/check-receipt-parity.mjs
 *   node apps/docs/scripts/check-receipt-parity.mjs --root /path/to/repo
 *   node apps/docs/scripts/check-receipt-parity.mjs --root . --json
 *   node apps/docs/scripts/check-receipt-parity.mjs --root . --strict
 *
 * Exit codes: 0 no hard errors (warnings allowed unless --strict), 1 a check
 * failed (or any warning under --strict), 2 bad arguments or root.
 *
 * Ground truth receipts:
 *   - evals/tier-ladder/results/tier-comparison.json
 *   - evals/live-benchmark/results/live-4model-report.json
 *
 * Checks:
 *   1. tier-comparison.json internal consistency: all four tiers A–D present,
 *      zero provider errors and zero forbidden hits anywhere in the receipt.
 *   2. live-4model-report.json internal consistency: three arms present, pass
 *      rates agree with passed/total, ingest error lists are empty, every
 *      paired comparison carries a verdict and agrees with its arms.
 *   3. tier-comparison.md reconciles against tier-comparison.json: headline
 *      matrix (5-core, all-suite, Δ vs A, p50/p95, forbidden hits) and the
 *      multi-hop & synthesis separation block (score, Δ vs C, ratio).
 *   4. apps/skills-portal/public/cortex/SKILL.md carries all four tier 5-core
 *      and all-suite scores, latency, Δ vs A, forbidden hits, the incremental
 *      upgrade deltas and the Tier D enrichment receipts (dropped quotes,
 *      skipped low-signal), all matching tier-comparison.json.
 *   5. README.md, apps/docs/pages/v1-vs-v2.mdx and SKILL.md carry the same
 *      tier-ladder scores; where they cite the 60-query institutional pass
 *      rate, a value that does not match the latest committed
 *      live-4model-report.json is a warning unless the paragraph clearly
 *      distinguishes it (frozen v1, prior report, quick snapshot, superseded,
 *      historical). Wrapped prose is inspected with the adjacent lines so a
 *      label and its percentages may span a newline.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = resolve(SCRIPT_DIR, "../../..");

const TIER_JSON = "evals/tier-ladder/results/tier-comparison.json";
const TIER_MD = "evals/tier-ladder/results/tier-comparison.md";
const LIVE_JSON = "evals/live-benchmark/results/live-4model-report.json";
const SKILL_MD = "apps/skills-portal/public/cortex/SKILL.md";
const README_MD = "README.md";
const V1_V2_MDX = "apps/docs/pages/v1-vs-v2.mdx";
const RECON_JSON = "evals/tier-ladder/results/reconciliation-2026-12-11-vs-17.json";
const RECON_MD = "evals/tier-ladder/results/reconciliation-2026-12-11-vs-17.md";
const ZUDOKU_CONFIG = "apps/docs/zudoku.config.tsx";
const BENCHMARKS_DIR = "apps/docs/pages/benchmarks";

/** The nine public `/benchmarks/*` pages wired into zudoku.config.tsx. */
const BENCHMARK_PAGES = [
  "overview",
  "external",
  "authored",
  "accountability",
  "operations",
  "release-comparisons",
  "known-limitations",
  "reproduce",
  "independent-reproductions",
];

const RECONCILIATION_SCHEMA = "cortex/reconciliation-receipt@1";
const EXPECTED_SPLIT_SUITES = 7;

/** Internal campaign markers that must never leak into public benchmark pages. */
const INTERNAL_WAVE_RE = /\bWave\s+\d+\b|\bW27F\b/u;

/** Public-safety leak scan for receipts (secrets and private filesystem paths). */
const LEAK_URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)\]}]+/gi;
const LEAK_IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const LEAK_BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const LEAK_KEY_RE = /\b(?:sk-[A-Za-z0-9_-]{6,}|ctx_[A-Za-z0-9_-]{6,}|cortex_(?:ro|in|rw|ad)_[A-Za-z0-9_-]{6,})/g;
const LEAK_HOME_RE = /(?<![A-Za-z0-9._-])(?:\/home\/[A-Za-z0-9._-]+|\/Users\/[A-Za-z0-9._-]+)/g;
const LEAK_FILE_URL_RE = /\bfile:\/\/[^\s"'<>)\]}]+/gi;
const LEAK_ENV_ASSIGN_RE = /\bCORTEX_[A-Z0-9_]+\s*=/g;

const EXPECTED_TIERS = ["A", "B", "C", "D"];
const EXPECTED_ARM_IDS = {
  naive: "naive-flat",
  tier0: "cortex-v2-local",
  full: "cortex-v2-full-4model",
};

/** Frozen v1 `search` pass rate cited as historical baseline in docs. */
const V1_HISTORICAL_PASS_PCT = 55.0;
const V1_HISTORICAL_PASSED = 33;

/** Prose markers that clearly distinguish a historical/snapshot claim. */
const DISTINGUISHED_MARKERS =
  /frozen|superseded|prior\b|earlier report|historical|not the latest|snapshot|quick[- ]scale|distinguish/iu;

class CheckError extends Error {}

function readText(path) {
  return readFileSync(path, "utf8");
}

function readJson(path) {
  return JSON.parse(readText(path));
}

function splitRow(line) {
  return line
    .trim()
    .replace(/^\|/u, "")
    .replace(/\|$/u, "")
    .split("|")
    .map((cell) => cell.trim());
}

function cleanCell(cell) {
  return cell.replace(/\*\*/gu, "").replace(/`/gu, "").trim();
}

/** Parse markdown pipe tables with their nearest heading. */
function parseMarkdownTables(source) {
  const lines = source.split(/\r?\n/u);
  const tables = [];
  let heading = "";
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const headingMatch = /^\s*#{1,6}\s+(.*)$/u.exec(line);
    if (headingMatch) {
      heading = headingMatch[1].replace(/\s+#+\s*$/u, "").trim();
      continue;
    }
    if (!/^\s*\|/u.test(line)) continue;
    const separator = lines[i + 1] ?? "";
    if (!/^\s*\|[\s:|-]+\|\s*$/u.test(separator)) continue;
    const header = splitRow(line);
    const rows = [];
    let j = i + 2;
    for (; j < lines.length; j += 1) {
      if (!/^\s*\|/u.test(lines[j])) break;
      rows.push({ cells: splitRow(lines[j]), line: j + 1 });
    }
    tables.push({ heading, header, rows, line: i + 1 });
    i = j - 1;
  }
  return tables;
}

function tierLetter(cell) {
  const bold = /\*\*([ABCD])\*\*/u.exec(cell ?? "");
  if (bold) return bold[1];
  const plain = /^([ABCD])\b/u.exec(cleanCell(cell ?? ""));
  return plain ? plain[1] : undefined;
}

function firstNumber(cell) {
  const match = /[-+]?\d[\d,]*(?:\.\d+)?/u.exec(cleanCell(cell ?? ""));
  if (!match) return undefined;
  const value = Number(match[0].replace(/,/gu, ""));
  return Number.isFinite(value) ? value : undefined;
}

function numbersMatch(found, expected, tolerance) {
  return Number.isFinite(found) && Math.abs(found - expected) <= tolerance;
}

function signedPts(value) {
  if (Math.abs(value) <= 0.005) return "0.00 pts";
  const sign = value > 0 ? "+" : "";
  return `${sign}${value.toFixed(2)} pts`;
}

/** Recursively inspect a receipt for numeric keys that must stay zero. */
function scanZeroKeys(value, pathSegments, visit) {
  if (Array.isArray(value)) {
    value.forEach((item, index) => scanZeroKeys(item, [...pathSegments, `[${index}]`], visit));
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, nested] of Object.entries(value)) {
      const nextPath = [...pathSegments, key];
      if ((key === "providerErrors" || key === "forbiddenHits") && typeof nested === "number") {
        visit(nextPath, key, nested);
        continue;
      }
      scanZeroKeys(nested, nextPath, visit);
    }
  }
}

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

/** Numeric receipt value, or undefined when the field is missing/non-numeric. */
function finiteOrUndefined(value) {
  return isFiniteNumber(value) ? value : undefined;
}

function extractTiers(tierReceipt) {
  const map = new Map();
  const tiers = Array.isArray(tierReceipt?.tiers) ? tierReceipt.tiers : [];
  for (const tier of tiers) {
    const letter = typeof tier?.tier === "string" ? tier.tier : undefined;
    if (!letter) continue;
    map.set(letter, {
      letter,
      fiveCore: finiteOrUndefined(tier.macroComposite),
      allSuite: finiteOrUndefined(tier.allSuitesComposite),
      deltaVsA: finiteOrUndefined(tier.deltaVsTierA),
      p50Ms: finiteOrUndefined(tier.queryLatency?.p50Ms),
      p95Ms: finiteOrUndefined(tier.queryLatency?.p95Ms),
      providerErrors: finiteOrUndefined(tier.usage?.providerErrors),
      forbiddenHits: finiteOrUndefined(tier.forbiddenHits),
      multihop: tier.multihopBlock
        ? {
            score: finiteOrUndefined(tier.multihopBlock.score),
            deltaVsC: finiteOrUndefined(tier.multihopBlock.deltaVsC),
            ratioVsC: finiteOrUndefined(tier.multihopBlock.ratioVsC),
          }
        : undefined,
      enrichment: tier.enrichment
        ? {
            skippedLowSignal: finiteOrUndefined(tier.enrichment.skippedLowSignal),
            quoteDropped: finiteOrUndefined(tier.enrichment.efficiency?.quoteDropped),
            providerErrors: finiteOrUndefined(tier.usage?.providerErrors),
          }
        : undefined,
    });
  }
  return map;
}

/** Report missing/non-numeric fields used by the parity checks. */
function validateTierFields(tiersArray, ctx) {
  const { addError, bump } = ctx;
  for (const tier of tiersArray) {
    const letter = typeof tier?.tier === "string" ? tier.tier : undefined;
    if (!letter) continue;
    const required = [
      ["macroComposite", tier.macroComposite],
      ["allSuitesComposite", tier.allSuitesComposite],
      ["queryLatency.p50Ms", tier.queryLatency?.p50Ms],
      ["queryLatency.p95Ms", tier.queryLatency?.p95Ms],
    ];
    if (tier.multihopBlock !== undefined) {
      required.push(
        ["multihopBlock.score", tier.multihopBlock?.score],
        ["multihopBlock.deltaVsC", tier.multihopBlock?.deltaVsC],
        ["multihopBlock.ratioVsC", tier.multihopBlock?.ratioVsC],
      );
    }
    for (const [field, value] of required) {
      bump();
      if (!isFiniteNumber(value)) {
        addError(
          "receipt-consistency",
          `${TIER_JSON}: tier ${letter} is missing numeric field ${field}`,
          { file: TIER_JSON },
        );
      }
    }
  }
}

/**
 * Check one documentation file's tier-ladder headline table against the
 * receipt. Required columns: 5-core and all-suite. Optional columns are
 * checked when the table exposes them.
 */
function checkDocTiers(source, relPath, tiers, tables, ctx) {
  const { addError, bump } = ctx;
  const table = tables.find((candidate) => {
    const hasFive = candidate.header.some((cell) => /5-core/iu.test(cell));
    const hasAll = candidate.header.some((cell) => /all.?suite/iu.test(cell));
    return hasFive && hasAll;
  });
  bump();
  if (!table) {
    addError("doc-tier-parity", `${relPath}: tier-ladder headline table with 5-core and all-suite columns is missing`, {
      file: relPath,
    });
    return;
  }

  const idx = {
    five: table.header.findIndex((cell) => /5-core/iu.test(cell)),
    all: table.header.findIndex((cell) => /all.?suite/iu.test(cell)),
    delta: table.header.findIndex((cell) => /Δ|delta/iu.test(cell)),
    latency: table.header.findIndex((cell) => /p50/iu.test(cell) && /p95/iu.test(cell)),
    forbidden: table.header.findIndex((cell) => /forbidden/iu.test(cell)),
    provider: table.header.findIndex((cell) => /provider/iu.test(cell)),
  };

  const rows = new Map();
  for (const row of table.rows) {
    const letter = tierLetter(row.cells[0]);
    if (letter && !rows.has(letter)) rows.set(letter, row);
  }

  for (const letter of EXPECTED_TIERS) {
    const expected = tiers.get(letter);
    if (!expected) continue;
    const row = rows.get(letter);
    bump();
    if (!row) {
      addError("doc-tier-parity", `${relPath}: tier ${letter} row is missing from the tier-ladder table`, {
        file: relPath,
      });
      continue;
    }

    const cellFive = row.cells[idx.five];
    const foundFive = firstNumber(cellFive);
    bump();
    if (expected.fiveCore !== undefined && !numbersMatch(foundFive, expected.fiveCore, 0.005)) {
      addError(
        "doc-tier-parity",
        `${relPath}:${row.line}: tier ${letter} 5-core composite ${cellFive} does not match receipt ${expected.fiveCore.toFixed(2)}`,
        { file: relPath, line: row.line },
      );
    }

    const cellAll = row.cells[idx.all];
    const foundAll = firstNumber(cellAll);
    bump();
    if (expected.allSuite !== undefined && !numbersMatch(foundAll, expected.allSuite, 0.005)) {
      addError(
        "doc-tier-parity",
        `${relPath}:${row.line}: tier ${letter} all-suite composite ${cellAll} does not match receipt ${expected.allSuite.toFixed(2)}`,
        { file: relPath, line: row.line },
      );
    }

    if (idx.delta >= 0) {
      const cell = row.cells[idx.delta];
      const found = firstNumber(cell);
      bump();
      if (expected.deltaVsA !== undefined && !numbersMatch(found, expected.deltaVsA, 0.005)) {
        addError(
          "doc-tier-parity",
          `${relPath}:${row.line}: tier ${letter} Δ vs A ${cell} does not match receipt ${signedPts(expected.deltaVsA)}`,
          { file: relPath, line: row.line },
        );
      }
    }

    if (idx.latency >= 0) {
      const cell = cleanCell(row.cells[idx.latency] ?? "");
      const match = /([\d.]+)\s*\/\s*([\d.]+)\s*ms/u.exec(cell);
      bump();
      if (
        expected.p50Ms !== undefined &&
        expected.p95Ms !== undefined &&
        (!match ||
          !numbersMatch(Number(match[1]), expected.p50Ms, 0.06) ||
          !numbersMatch(Number(match[2]), expected.p95Ms, 0.06))
      ) {
        addError(
          "doc-tier-parity",
          `${relPath}:${row.line}: tier ${letter} query p50/p95 ${row.cells[idx.latency]} does not match receipt ${expected.p50Ms.toFixed(1)} / ${expected.p95Ms.toFixed(1)} ms`,
          { file: relPath, line: row.line },
        );
      }
    }

    if (idx.forbidden >= 0) {
      const cell = row.cells[idx.forbidden];
      const found = firstNumber(cell);
      bump();
      if (expected.forbiddenHits !== undefined && found !== expected.forbiddenHits) {
        addError(
          "doc-tier-parity",
          `${relPath}:${row.line}: tier ${letter} forbidden hits ${cell} does not match receipt ${expected.forbiddenHits}`,
          { file: relPath, line: row.line },
        );
      }
    }

    if (idx.provider >= 0) {
      const cell = row.cells[idx.provider];
      const found = firstNumber(cell);
      bump();
      if (expected.providerErrors !== undefined && found !== expected.providerErrors) {
        addError(
          "doc-tier-parity",
          `${relPath}:${row.line}: tier ${letter} provider errors ${cell} does not match receipt ${expected.providerErrors}`,
          { file: relPath, line: row.line },
        );
      }
    }
  }
}

/** Check any multi-hop & synthesis separation block table against the receipt. */
function checkMultihopTable(relPath, tiers, tables, ctx, required) {
  const { addError, bump } = ctx;
  const table = tables.find((candidate) => candidate.header.some((cell) => /block composite/iu.test(cell)));
  bump();
  if (!table) {
    if (required) {
      addError("receipt-md-parity", `${relPath}: multi-hop & synthesis separation block table is missing`, {
        file: relPath,
      });
    }
    return;
  }

  const idx = {
    score: table.header.findIndex((cell) => /block composite/iu.test(cell)),
    delta: table.header.findIndex((cell) => /Δ vs C/iu.test(cell)),
    ratio: table.header.findIndex((cell) => /ratio/iu.test(cell)),
  };
  const rows = new Map();
  for (const row of table.rows) {
    const letter = tierLetter(row.cells[0]);
    if (letter && !rows.has(letter)) rows.set(letter, row);
  }
  for (const letter of EXPECTED_TIERS) {
    const expected = tiers.get(letter)?.multihop;
    if (!expected) continue;
    const row = rows.get(letter);
    bump();
    if (!row) {
      addError("receipt-md-parity", `${relPath}: tier ${letter} row is missing from the multi-hop block table`, {
        file: relPath,
      });
      continue;
    }
    if (idx.score >= 0) {
      const cell = row.cells[idx.score];
      const found = firstNumber(cell);
      bump();
      if (expected.score !== undefined && !numbersMatch(found, expected.score, 0.005)) {
        addError(
          "receipt-md-parity",
          `${relPath}:${row.line}: tier ${letter} multi-hop block score ${cell} does not match receipt ${expected.score.toFixed(2)}`,
          { file: relPath, line: row.line },
        );
      }
    }
    if (idx.delta >= 0) {
      const cell = row.cells[idx.delta];
      const found = firstNumber(cell);
      bump();
      if (expected.deltaVsC !== undefined && !numbersMatch(found, expected.deltaVsC, 0.005)) {
        addError(
          "receipt-md-parity",
          `${relPath}:${row.line}: tier ${letter} multi-hop Δ vs C ${cell} does not match receipt ${signedPts(expected.deltaVsC)}`,
          { file: relPath, line: row.line },
        );
      }
    }
    if (idx.ratio >= 0) {
      const cell = row.cells[idx.ratio];
      const found = firstNumber(cell);
      bump();
      if (expected.ratioVsC !== undefined && !numbersMatch(found, expected.ratioVsC, 0.0006)) {
        addError(
          "receipt-md-parity",
          `${relPath}:${row.line}: tier ${letter} multi-hop ratio vs C ${cell} does not match receipt ${expected.ratioVsC.toFixed(3)}`,
          { file: relPath, line: row.line },
        );
      }
    }
  }
}

/** SKILL.md prose claims: incremental upgrade deltas and enrichment receipts. */
function checkSkillProse(source, relPath, tiers, ctx) {
  const { addError, bump } = ctx;
  const normalized = source.replace(/\s+/gu, " ");
  const tierA = tiers.get("A");
  const tierB = tiers.get("B");
  const tierC = tiers.get("C");
  const tierD = tiers.get("D");
  const lineOf = (needle) => {
    const index = source.indexOf(needle);
    if (index < 0) return undefined;
    return source.slice(0, index).split(/\r?\n/u).length;
  };

  const deltaChecks = [
    {
      pattern: /Tier B,\s*\+([\d.]+)\s*pts 5-core/iu,
      expected: tierA && tierB ? tierB.fiveCore - tierA.fiveCore : undefined,
      label: "Tier B upgrade delta",
      snippet: "Tier B,",
    },
    {
      pattern: /Tier C,\s*\+([\d.]+)/iu,
      expected: tierB && tierC ? tierC.fiveCore - tierB.fiveCore : undefined,
      label: "Tier C upgrade delta",
      snippet: "Tier C,",
    },
    {
      pattern: /Tier D,\s*\+([\d.]+)\s*headline/iu,
      expected: tierC && tierD ? tierD.fiveCore - tierC.fiveCore : undefined,
      label: "Tier D headline delta",
      snippet: "Tier D,",
    },
    {
      pattern: /\+([\d.]+)\s*pp on multi-hop\/synthesis/iu,
      expected: tierD?.multihop?.deltaVsC,
      label: "Tier D multi-hop block delta",
      snippet: "pp on multi-hop/synthesis",
    },
  ];
  for (const check of deltaChecks) {
    if (!Number.isFinite(check.expected)) continue;
    const match = check.pattern.exec(normalized);
    bump();
    if (!match) continue;
    const found = Number(match[1]);
    bump();
    if (!numbersMatch(found, check.expected, 0.005)) {
      const line = lineOf(check.snippet);
      addError(
        "skill-parity",
        `${relPath}${line ? `:${line}` : ""}: ${check.label} +${match[1]} does not match receipt +${check.expected.toFixed(2)}`,
        { file: relPath, ...(line ? { line } : {}) },
      );
    }
  }

  const enrichment = tierD?.enrichment;
  if (enrichment) {
    const dropped = /`?(\d[\d,]*)`?\s+dropped quotes/iu.exec(normalized);
    if (dropped) {
      bump();
      const found = Number(dropped[1].replace(/,/gu, ""));
      bump();
      if (enrichment.quoteDropped !== undefined && found !== enrichment.quoteDropped) {
        addError(
          "skill-parity",
          `${relPath}: Tier D dropped quotes ${found} does not match receipt ${enrichment.quoteDropped}`,
          { file: relPath },
        );
      }
    }
    const skipped = /`?(\d[\d,]*)`?\s+`?skipped_low_signal`?/iu.exec(normalized);
    if (skipped) {
      bump();
      const found = Number(skipped[1].replace(/,/gu, ""));
      bump();
      if (enrichment.skippedLowSignal !== undefined && found !== enrichment.skippedLowSignal) {
        addError(
          "skill-parity",
          `${relPath}: Tier D skipped low-signal chunks ${found} does not match receipt ${enrichment.skippedLowSignal}`,
          { file: relPath },
        );
      }
    }
  }
}

/** README prose: low-signal stub count when cited. */
function checkReadmeEnrichmentProse(source, relPath, tiers, ctx) {
  const { addError, bump } = ctx;
  const enrichment = tiers.get("D")?.enrichment;
  if (!enrichment) return;
  const normalized = source.replace(/\s+/gu, " ");
  const match = /`?(\d[\d,]*)`?\s+low-signal stubs/iu.exec(normalized);
  if (!match) return;
  bump();
  const found = Number(match[1].replace(/,/gu, ""));
  bump();
  if (enrichment.skippedLowSignal !== undefined && found !== enrichment.skippedLowSignal) {
    addError(
      "skill-parity",
      `${relPath}: Tier D low-signal stub count ${found} does not match receipt ${enrichment.skippedLowSignal}`,
      { file: relPath },
    );
  }
}

/**
 * Flag 60-query institutional pass-rate claims that disagree with the latest
 * committed live-4model-report.json unless clearly distinguished.
 */
function checkLivePassRates(source, relPath, live, ctx) {
  const { addWarning, bump } = ctx;
  if (!live?.arms) return;
  const naive = live.arms.naive;
  const tier0 = live.arms.tier0;
  const full = live.arms.full;
  if (!naive || !tier0 || !full) return;

  const canonicalPcts = [naive, tier0, full].map((arm) => arm.passRate * 100);
  const canonicalFractions = [naive, tier0, full].map((arm) => `${arm.passed}/${arm.total}`);
  const summary =
    `latest live-4model-report.json arms are naive ${canonicalPcts[0].toFixed(1)}% (${canonicalFractions[0]}), ` +
    `tier0 ${canonicalPcts[1].toFixed(1)}% (${canonicalFractions[1]}), ` +
    `full ${canonicalPcts[2].toFixed(1)}% (${canonicalFractions[2]})`;

  const PASS_CLUSTER =
    /pass\s*rate|institutional|keyless|benchmark|\d+\s*\/\s*60|full\s*(?:4-model|stack)|four-model|Tier\s*0/iu;

  // Ignore HTML attribute percentages such as width="100%".
  const lines = source.split(/\r?\n/u).map((line) => line.replace(/\bwidth="\d+%"/gu, 'width=""'));
  lines.forEach((line, index) => {
    // Wrapped prose may put the pass-rate label on an adjacent line; inspect
    // the current line together with its immediate neighbours.
    const prev = lines[index - 1] ?? "";
    const next = lines[index + 1] ?? "";
    const context = `${prev} ${line} ${next}`;
    const baseOffset = prev.length + 1;
    const windowAround = (startInLine, endInLine) =>
      context.slice(
        Math.max(0, baseOffset + startInLine - 40),
        Math.min(context.length, baseOffset + endInLine + 40),
      );

    const isPassRateContext = /pass\s*rate|institutional|\d+\s*\/\s*60\b|keyless/iu.test(context);
    if (!isPassRateContext) return;
    if (DISTINGUISHED_MARKERS.test(context)) return;
    const hasV1 = /\bv1\b/iu.test(context);

    const seen = new Set();
    for (const match of line.matchAll(/(\d+(?:\.\d+)?)\s*%/gu)) {
      const raw = match[1];
      const value = Number(raw);
      if (!Number.isFinite(value)) continue;
      if (!PASS_CLUSTER.test(windowAround(match.index, match.index + match[0].length))) continue;
      // A pass-rate claim is not followed by another metric name.
      const tail = context.slice(
        baseOffset + match.index + match[0].length,
        baseOffset + match.index + match[0].length + 28,
      );
      if (
        /^\s*`?\s*(?:escalation|all-?support|recall|mrr|ndcg|theme[\s-]coverage|alias[\s-]resolution|non-?redundancy|coverage|forbidden|of\b)/iu.test(
          tail,
        )
      ) {
        continue;
      }
      bump();
      if (canonicalPcts.some((expected) => numbersMatch(value, expected, 0.06))) continue;
      if (hasV1 && numbersMatch(value, V1_HISTORICAL_PASS_PCT, 0.06)) continue;
      const key = `pct:${raw}`;
      if (seen.has(key)) continue;
      seen.add(key);
      addWarning(
        "live-pass-rate-drift",
        `${relPath}:${index + 1}: cites pass rate ${raw}% but ${summary}`,
        { file: relPath, line: index + 1 },
      );
    }

    for (const match of line.matchAll(/\b(\d+)\s*\/\s*60\b/gu)) {
      const raw = match[0].replace(/\s+/gu, "");
      const passed = Number(match[1]);
      bump();
      if (canonicalFractions.some((expected) => expected === `${passed}/60`)) continue;
      if (hasV1 && passed === V1_HISTORICAL_PASSED) continue;
      const key = `frac:${raw}`;
      if (seen.has(key)) continue;
      seen.add(key);
      addWarning(
        "live-pass-rate-drift",
        `${relPath}:${index + 1}: cites ${raw} but ${summary}`,
        { file: relPath, line: index + 1 },
      );
    }
  });
}

function isValidIpv4(text) {
  const parts = text.split(".");
  if (parts.length !== 4) return false;
  return parts.every((part) => /^\d{1,3}$/u.test(part) && Number(part) <= 255);
}

function isPrivateLeakHost(hostname) {
  let host = hostname.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  host = host.replace(/\.$/u, "");
  if (host.length === 0) return false;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (isValidIpv4(host)) {
    const parts = host.split(".").map(Number);
    const a = parts[0];
    const b = parts[1];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return (
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".lan") ||
    host.endsWith(".corp") ||
    host.endsWith(".home") ||
    host.endsWith(".private") ||
    host.endsWith(".intranet")
  );
}

function isPrivateLeakUrl(raw) {
  const trimmed = raw.replace(/[.,;:]+$/u, "");
  try {
    return isPrivateLeakHost(new URL(trimmed).hostname);
  } catch {
    const afterScheme = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//iu, "");
    const authority = afterScheme.split(/[/?#]/u)[0] ?? "";
    const withoutCreds = authority.includes("@")
      ? authority.slice(authority.lastIndexOf("@") + 1)
      : authority;
    const host = withoutCreds.replace(/^\[/u, "").replace(/\]$/u, "").replace(/:\d+$/u, "");
    return isPrivateLeakHost(host);
  }
}

/** Scan a public receipt for secrets, private URLs/IPs and local paths. */
function scanPublicLeaks(serialized) {
  const leaks = [];
  const seen = new Set();
  const add = (kind, match) => {
    const key = `${kind}\u0000${match}`;
    if (seen.has(key)) return;
    seen.add(key);
    leaks.push({ kind, match });
  };
  for (const match of serialized.matchAll(LEAK_URL_RE)) {
    const raw = match[0];
    if (raw.length > 0 && isPrivateLeakUrl(raw)) add("private_url", raw.replace(/[.,;:]+$/u, ""));
  }
  for (const match of serialized.matchAll(LEAK_IPV4_RE)) {
    const raw = match[0];
    if (raw.length > 0 && isValidIpv4(raw)) add("ipv4", raw);
  }
  for (const match of serialized.matchAll(LEAK_BEARER_RE)) {
    if (match[0].length > 0) add("bearer_token", match[0]);
  }
  for (const match of serialized.matchAll(LEAK_KEY_RE)) {
    if (match[0].length > 0) add("api_key", match[0]);
  }
  for (const match of serialized.matchAll(LEAK_HOME_RE)) {
    if (match[0].length > 0) add("private_path", match[0]);
  }
  for (const match of serialized.matchAll(LEAK_FILE_URL_RE)) {
    if (match[0].length > 0) add("private_path", match[0]);
  }
  for (const match of serialized.matchAll(LEAK_ENV_ASSIGN_RE)) {
    if (match[0].length > 0) add("env_secret_assignment", match[0]);
  }
  return leaks;
}

/**
 * Reconciliation receipt (`cortex/reconciliation-receipt@1`) parity:
 * schema, the seven split hashes against tier-comparison.json, zero
 * secret/private-path leaks, and agreement with its markdown receipt.
 */
function checkReconciliationReceipt(root, tierReceipt, tiers, ctx) {
  const { addError, bump } = ctx;
  const jsonPath = resolve(root, RECON_JSON);
  bump();
  if (!existsSync(jsonPath)) {
    addError("reconciliation", `missing receipt ${RECON_JSON}`, { file: RECON_JSON });
    return;
  }
  let raw;
  let recon;
  try {
    raw = readText(jsonPath);
    recon = JSON.parse(raw);
  } catch (error) {
    addError("reconciliation", `${RECON_JSON} is not valid JSON: ${error.message}`, { file: RECON_JSON });
    return;
  }

  bump();
  if (recon?.schema !== RECONCILIATION_SCHEMA) {
    addError(
      "reconciliation",
      `${RECON_JSON}: schema is ${JSON.stringify(recon?.schema ?? null)}, expected "${RECONCILIATION_SCHEMA}"`,
      { file: RECON_JSON },
    );
  }

  // ---- split hashes must match the seven suites in tier-comparison.json ----
  const tierSuites = Array.isArray(tierReceipt?.suites) ? tierReceipt.suites : [];
  const tierHashBySuite = new Map(
    tierSuites
      .filter((suite) => typeof suite?.id === "string" && typeof suite?.splitHash === "string")
      .map((suite) => [suite.id, suite.splitHash]),
  );
  const splitHashes = recon?.splitHashes;
  bump();
  if (!splitHashes || !Array.isArray(splitHashes.suites)) {
    addError("reconciliation", `${RECON_JSON}: splitHashes.suites is missing`, { file: RECON_JSON });
  } else {
    bump();
    if (splitHashes.matched !== EXPECTED_SPLIT_SUITES) {
      addError(
        "reconciliation",
        `${RECON_JSON}: splitHashes.matched is ${JSON.stringify(splitHashes.matched ?? null)}, expected ${EXPECTED_SPLIT_SUITES}`,
        { file: RECON_JSON },
      );
    }
    bump();
    if (splitHashes.allMatch !== true) {
      addError("reconciliation", `${RECON_JSON}: splitHashes.allMatch is not true`, { file: RECON_JSON });
    }
    bump();
    if (splitHashes.suites.length !== EXPECTED_SPLIT_SUITES) {
      addError(
        "reconciliation",
        `${RECON_JSON}: splitHashes.suites has ${splitHashes.suites.length} entries, expected ${EXPECTED_SPLIT_SUITES}`,
        { file: RECON_JSON },
      );
    }
    const seenSuites = new Set();
    for (const entry of splitHashes.suites) {
      const suite = entry?.suite;
      if (typeof suite !== "string") {
        bump();
        addError("reconciliation", `${RECON_JSON}: splitHashes entry without a suite id`, { file: RECON_JSON });
        continue;
      }
      seenSuites.add(suite);
      const expected = tierHashBySuite.get(suite);
      bump();
      if (expected === undefined) {
        addError(
          "reconciliation",
          `${RECON_JSON}: splitHashes suite "${suite}" is not in ${TIER_JSON}`,
          { file: RECON_JSON },
        );
        continue;
      }
      for (const side of ["before", "after"]) {
        bump();
        if (entry?.[side] !== expected) {
          addError(
            "reconciliation",
            `${RECON_JSON}: split hash for ${suite} (${side}) ${JSON.stringify(entry?.[side] ?? null)} does not match ${TIER_JSON} ${expected}`,
            { file: RECON_JSON },
          );
        }
      }
      bump();
      if (entry?.match !== true) {
        addError("reconciliation", `${RECON_JSON}: split hash for ${suite} is not marked match: true`, {
          file: RECON_JSON,
        });
      }
    }
    for (const suite of tierHashBySuite.keys()) {
      bump();
      if (!seenSuites.has(suite)) {
        addError("reconciliation", `${RECON_JSON}: splitHashes is missing suite "${suite}" from ${TIER_JSON}`, {
          file: RECON_JSON,
        });
      }
    }
  }

  // ---- zero secret / private-path leaks ------------------------------------
  const leaks = scanPublicLeaks(raw);
  bump();
  if (leaks.length === 0) {
    // counted once as a clean scan; every leak adds its own error below
  }
  for (const leak of leaks) {
    addError(
      "reconciliation-leak",
      `${RECON_JSON}: public-safety leak (${leak.kind}): ${leak.match}`,
      { file: RECON_JSON },
    );
  }

  // ---- reconcile with the markdown receipt ---------------------------------
  const mdPath = resolve(root, RECON_MD);
  bump();
  if (!existsSync(mdPath)) {
    addError("reconciliation-md-parity", `missing receipt ${RECON_MD}`, { file: RECON_MD });
    return;
  }
  const mdSource = readText(mdPath);

  if (typeof recon?.schema === "string") {
    bump();
    if (!mdSource.includes(recon.schema)) {
      addError(
        "reconciliation-md-parity",
        `${RECON_MD}: does not name schema ${recon.schema}`,
        { file: RECON_MD },
      );
    }
  }
  const canonical = recon?.canonicalRun ?? {};
  for (const [label, value] of [
    ["canonical commit", canonical.canonicalCommit],
    ["release tag", canonical.releaseTag],
    ["executedAt", canonical.executedAt],
  ]) {
    if (typeof value !== "string" || value.length === 0) continue;
    bump();
    if (!mdSource.includes(value)) {
      addError("reconciliation-md-parity", `${RECON_MD}: does not mention ${label} ${value}`, {
        file: RECON_MD,
      });
    }
  }
  const matched = finiteOrUndefined(recon?.queryDumpReconciliation?.records?.matched);
  if (matched !== undefined) {
    bump();
    if (!new RegExp(`\\b${matched}\\b`, "u").test(mdSource)) {
      addError(
        "reconciliation-md-parity",
        `${RECON_MD}: does not mention the ${matched} matched pairs reported in ${RECON_JSON}`,
        { file: RECON_MD },
      );
    }
  }

  const mdTables = parseMarkdownTables(mdSource);
  if (tierReceipt) {
    // The canonical Dec 17 ladder headline table must match tier-comparison.json.
    checkDocTiers(mdSource, RECON_MD, tiers, mdTables, ctx);
  }

  const headlineVerdict =
    recon?.queryDumpReconciliation?.headlineVerdict ?? recon?.answer?.verdict;
  if (typeof headlineVerdict === "string" && headlineVerdict.length > 0) {
    bump();
    if (!mdSource.toLowerCase().includes(headlineVerdict.toLowerCase())) {
      addError(
        "reconciliation-md-parity",
        `${RECON_MD}: does not state the headline verdict "${headlineVerdict}"`,
        { file: RECON_MD },
      );
    }
  }

  // Per-tier overall paired table (section 2) vs queryDumpReconciliation.tiers.
  const reconTiers = Array.isArray(recon?.queryDumpReconciliation?.tiers)
    ? recon.queryDumpReconciliation.tiers
    : [];
  const overallTable = mdTables.find(
    (candidate) =>
      candidate.header.some((cell) => /matched n/iu.test(cell)) &&
      candidate.header.some((cell) => /before mean/iu.test(cell)) &&
      candidate.header.some((cell) => /after mean/iu.test(cell)) &&
      candidate.header.some((cell) => /verdict/iu.test(cell)),
  );
  bump();
  if (!overallTable) {
    addError(
      "reconciliation-md-parity",
      `${RECON_MD}: per-tier paired statistics table is missing`,
      { file: RECON_MD },
    );
  } else if (reconTiers.length > 0) {
    const idx = {
      n: overallTable.header.findIndex((cell) => /matched n/iu.test(cell)),
      before: overallTable.header.findIndex((cell) => /before mean/iu.test(cell)),
      after: overallTable.header.findIndex((cell) => /after mean/iu.test(cell)),
      delta: overallTable.header.findIndex((cell) => /mean Δ|mean delta/iu.test(cell)),
      wins: overallTable.header.findIndex((cell) => /^wins$/iu.test(cleanCell(cell))),
      losses: overallTable.header.findIndex((cell) => /^losses$/iu.test(cleanCell(cell))),
      ties: overallTable.header.findIndex((cell) => /^ties$/iu.test(cleanCell(cell))),
      p: overallTable.header.findIndex((cell) => /sign-test p/iu.test(cell)),
      verdict: overallTable.header.findIndex((cell) => /^verdict$/iu.test(cleanCell(cell))),
    };
    const rows = new Map();
    for (const row of overallTable.rows) {
      const letter = tierLetter(row.cells[0]);
      if (letter && !rows.has(letter)) rows.set(letter, row);
    }
    for (const expectedTier of reconTiers) {
      const letter = expectedTier?.tier;
      const expected = expectedTier?.overall;
      if (typeof letter !== "string" || !expected) continue;
      const row = rows.get(letter);
      bump();
      if (!row) {
        addError(
          "reconciliation-md-parity",
          `${RECON_MD}: tier ${letter} row is missing from the paired statistics table`,
          { file: RECON_MD },
        );
        continue;
      }
      const exactFields = [
        ["n", idx.n, expected.n],
        ["wins", idx.wins, expected.wins],
        ["losses", idx.losses, expected.losses],
        ["ties", idx.ties, expected.ties],
      ];
      for (const [label, column, want] of exactFields) {
        if (column < 0 || !isFiniteNumber(want)) continue;
        const found = firstNumber(row.cells[column]);
        bump();
        if (found !== want) {
          addError(
            "reconciliation-md-parity",
            `${RECON_MD}:${row.line}: tier ${letter} ${label} ${row.cells[column]} does not match ${RECON_JSON} ${want}`,
            { file: RECON_MD, line: row.line },
          );
        }
      }
      const approxFields = [
        ["before mean", idx.before, expected.beforeMean],
        ["after mean", idx.after, expected.afterMean],
        ["mean delta", idx.delta, expected.meanDelta],
        ["sign-test p", idx.p, expected.signTestP],
      ];
      for (const [label, column, want] of approxFields) {
        if (column < 0 || !isFiniteNumber(want)) continue;
        const found = firstNumber(row.cells[column]);
        bump();
        if (!numbersMatch(found, want, 0.0001)) {
          addError(
            "reconciliation-md-parity",
            `${RECON_MD}:${row.line}: tier ${letter} ${label} ${row.cells[column]} does not match ${RECON_JSON} ${want}`,
            { file: RECON_MD, line: row.line },
          );
        }
      }
      if (idx.verdict >= 0 && typeof expected.verdict === "string") {
        bump();
        if (cleanCell(row.cells[idx.verdict] ?? "").toLowerCase() !== expected.verdict.toLowerCase()) {
          addError(
            "reconciliation-md-parity",
            `${RECON_MD}:${row.line}: tier ${letter} verdict ${row.cells[idx.verdict]} does not match ${RECON_JSON} ${expected.verdict}`,
            { file: RECON_MD, line: row.line },
          );
        }
      }
    }
  }
}

/**
 * The nine public `/benchmarks/*.mdx` pages: all exist, are referenced in
 * `zudoku.config.tsx`, and carry zero internal "Wave N" / "W27F" markers.
 */
function checkBenchmarkPages(root, ctx) {
  const { addError, bump } = ctx;
  const configPath = resolve(root, ZUDOKU_CONFIG);
  bump();
  const configSource = existsSync(configPath) ? readText(configPath) : "";
  if (configSource.length === 0) {
    addError("benchmarks-docs", `missing ${ZUDOKU_CONFIG}`, { file: ZUDOKU_CONFIG });
  }
  for (const name of BENCHMARK_PAGES) {
    const relPath = `${BENCHMARKS_DIR}/${name}.mdx`;
    const fullPath = resolve(root, relPath);
    const route = `/benchmarks/${name}`;
    bump();
    if (configSource.length > 0 && !configSource.includes(`"${route}"`) && !configSource.includes(`'${route}'`)) {
      addError(
        "benchmarks-docs",
        `${ZUDOKU_CONFIG}: benchmark page ${route} is not referenced in the navigation`,
        { file: ZUDOKU_CONFIG },
      );
    }
    bump();
    if (!existsSync(fullPath)) {
      addError("benchmarks-docs", `missing benchmark page ${relPath}`, { file: relPath });
      continue;
    }
    const source = readText(fullPath);
    const marker = INTERNAL_WAVE_RE.exec(source);
    bump();
    if (marker) {
      addError(
        "benchmarks-docs",
        `${relPath}: internal marker "${marker[0]}" in user-facing benchmark docs`,
        { file: relPath },
      );
    }
  }
}

/**
 * Pure receipt-consistency check. Reads only; writes nothing.
 * @param {string} rootDir repository root
 * @returns {{ok: boolean, checks: number, errors: object[], warnings: object[], findings: object[]}}
 */
export function checkReceiptParity(rootDir) {
  const root = resolve(rootDir ?? DEFAULT_ROOT);
  const findings = [];
  let checks = 0;
  const ctx = {
    bump: () => {
      checks += 1;
    },
    addError: (check, message, extra = {}) => {
      findings.push({ severity: "error", check, message, ...extra });
    },
    addWarning: (check, message, extra = {}) => {
      findings.push({ severity: "warning", check, message, ...extra });
    },
  };

  // ---- 1. Tier ladder receipt -------------------------------------------------
  const tierPath = resolve(root, TIER_JSON);
  let tierReceipt;
  ctx.bump();
  if (!existsSync(tierPath)) {
    ctx.addError("receipt", `missing receipt ${TIER_JSON}`, { file: TIER_JSON });
  } else {
    try {
      tierReceipt = readJson(tierPath);
    } catch (error) {
      ctx.addError("receipt", `${TIER_JSON} is not valid JSON: ${error.message}`, { file: TIER_JSON });
    }
  }

  const tiers = tierReceipt ? extractTiers(tierReceipt) : new Map();
  if (tierReceipt) {
    for (const letter of EXPECTED_TIERS) {
      ctx.bump();
      if (!tiers.has(letter)) {
        ctx.addError("receipt", `${TIER_JSON} is missing tier ${letter}`, { file: TIER_JSON });
      }
    }
    validateTierFields(Array.isArray(tierReceipt.tiers) ? tierReceipt.tiers : [], ctx);
    // Zero provider errors and zero forbidden hits anywhere in the receipt.
    scanZeroKeys(tierReceipt, [TIER_JSON], (pathSegments, key, value) => {
      ctx.bump();
      if (value !== 0) {
        const label = pathSegments.reduce(
          (acc, segment) => (segment.startsWith("[") ? `${acc}${segment}` : acc ? `${acc}.${segment}` : segment),
          "",
        );
        ctx.addError(
          "receipt-consistency",
          `${label} is ${value}, expected 0 (${key} must be zero)`,
          { file: TIER_JSON },
        );
      }
    });
  }

  // ---- 2. Live benchmark receipt ---------------------------------------------
  const livePath = resolve(root, LIVE_JSON);
  let liveReceipt;
  ctx.bump();
  if (!existsSync(livePath)) {
    ctx.addError("receipt", `missing receipt ${LIVE_JSON}`, { file: LIVE_JSON });
  } else {
    try {
      liveReceipt = readJson(livePath);
    } catch (error) {
      ctx.addError("receipt", `${LIVE_JSON} is not valid JSON: ${error.message}`, { file: LIVE_JSON });
    }
  }

  let live = null;
  if (liveReceipt) {
    const arms = Array.isArray(liveReceipt.arms) ? liveReceipt.arms : [];
    const armsById = new Map(arms.map((arm) => [arm?.id, arm]));
    for (const [role, id] of Object.entries(EXPECTED_ARM_IDS)) {
      ctx.bump();
      if (!armsById.has(id)) {
        ctx.addError("live-receipt", `${LIVE_JSON} is missing arm "${id}" (${role})`, { file: LIVE_JSON });
      }
    }
    for (const arm of arms) {
      if (!arm || typeof arm !== "object") continue;
      const { passed, total, passRate } = arm;
      ctx.bump();
      if (!Number.isFinite(passed) || !Number.isFinite(total) || total <= 0) {
        ctx.addError("live-receipt", `${LIVE_JSON} arm ${arm.id} has invalid total/passed`, { file: LIVE_JSON });
      } else if (!numbersMatch(passRate, passed / total, 0.001)) {
        ctx.addError(
          "live-receipt",
          `${LIVE_JSON} arm ${arm.id} passRate ${passRate} does not match ${passed}/${total}`,
          { file: LIVE_JSON },
        );
      }
      ctx.bump();
      if (Array.isArray(arm.ingest?.errors) && arm.ingest.errors.length > 0) {
        ctx.addError(
          "live-receipt",
          `${LIVE_JSON} arm ${arm.id} reports ${arm.ingest.errors.length} ingest error(s)`,
          { file: LIVE_JSON },
        );
      }
      const abstention = arm.safety?.abstentionAccuracy;
      if (abstention !== undefined) {
        ctx.bump();
        if (!Number.isFinite(abstention) || abstention < 0 || abstention > 1) {
          ctx.addError(
            "live-receipt",
            `${LIVE_JSON} arm ${arm.id} abstentionAccuracy ${abstention} is outside [0, 1]`,
            { file: LIVE_JSON },
          );
        }
      }
    }
    const comparisons = Array.isArray(liveReceipt.comparisons) ? liveReceipt.comparisons : [];
    ctx.bump();
    if (comparisons.length === 0) {
      ctx.addError("live-receipt", `${LIVE_JSON} has no paired comparisons`, { file: LIVE_JSON });
    }
    for (const comparison of comparisons) {
      if (!comparison || typeof comparison !== "object") continue;
      ctx.bump();
      if (!comparison.verdict) {
        ctx.addError(
          "live-receipt",
          `${LIVE_JSON} comparison ${comparison.id ?? "(unnamed)"} has no verdict`,
          { file: LIVE_JSON },
        );
      }
      const before = armsById.get(comparison.before);
      const after = armsById.get(comparison.after);
      if (before && after) {
        ctx.bump();
        if (
          !numbersMatch(comparison.beforeRate, before.passRate, 0.001) ||
          !numbersMatch(comparison.afterRate, after.passRate, 0.001)
        ) {
          ctx.addError(
            "live-receipt",
            `${LIVE_JSON} comparison ${comparison.id ?? "(unnamed)"} rates disagree with its arms`,
            { file: LIVE_JSON },
          );
        }
      }
    }
    live = { arms: {} };
    for (const [role, id] of Object.entries(EXPECTED_ARM_IDS)) {
      const arm = armsById.get(id);
      if (arm) live.arms[role] = arm;
    }
  }

  // ---- 3. tier-comparison.md vs tier-comparison.json -------------------------
  const mdPath = resolve(root, TIER_MD);
  ctx.bump();
  if (!existsSync(mdPath)) {
    ctx.addError("receipt-md-parity", `missing receipt ${TIER_MD}`, { file: TIER_MD });
  } else if (tierReceipt) {
    const mdSource = readText(mdPath);
    const mdTables = parseMarkdownTables(mdSource);
    checkDocTiers(mdSource, TIER_MD, tiers, mdTables, ctx);
    checkMultihopTable(TIER_MD, tiers, mdTables, ctx, true);
  }

  // ---- 4. SKILL.md ------------------------------------------------------------
  const skillPath = resolve(root, SKILL_MD);
  ctx.bump();
  if (!existsSync(skillPath)) {
    ctx.addError("skill-parity", `missing ${SKILL_MD}`, { file: SKILL_MD });
  } else {
    const skillSource = readText(skillPath);
    const skillTables = parseMarkdownTables(skillSource);
    if (tierReceipt) {
      checkDocTiers(skillSource, SKILL_MD, tiers, skillTables, ctx);
      checkSkillProse(skillSource, SKILL_MD, tiers, ctx);
    }
    if (liveReceipt) {
      checkLivePassRates(skillSource, SKILL_MD, live, ctx);
    }
  }

  // ---- 5. README.md and v1-vs-v2.mdx -----------------------------------------
  for (const relPath of [README_MD, V1_V2_MDX]) {
    const fullPath = resolve(root, relPath);
    ctx.bump();
    if (!existsSync(fullPath)) {
      ctx.addError("doc-parity", `missing ${relPath}`, { file: relPath });
      continue;
    }
    const source = readText(fullPath);
    const tables = parseMarkdownTables(source);
    if (tierReceipt) {
      checkDocTiers(source, relPath, tiers, tables, ctx);
      checkMultihopTable(relPath, tiers, tables, ctx, false);
      if (relPath === README_MD) checkReadmeEnrichmentProse(source, relPath, tiers, ctx);
    }
    if (liveReceipt) {
      checkLivePassRates(source, relPath, live, ctx);
    }
  }

  // ---- 6. Dec 11 vs Dec 17 reconciliation receipt ----------------------------
  checkReconciliationReceipt(root, tierReceipt, tiers, ctx);

  // ---- 7. Public /benchmarks documentation pages -----------------------------
  checkBenchmarkPages(root, ctx);

  const errors = findings.filter((finding) => finding.severity === "error");
  const warnings = findings.filter((finding) => finding.severity === "warning");
  return { ok: errors.length === 0, checks, errors, warnings, findings };
}

function parseArgs(argv) {
  const options = { root: DEFAULT_ROOT, json: false, strict: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      options.json = true;
    } else if (arg === "--strict") {
      options.strict = true;
    } else if (arg === "--root") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new CheckError("--root requires a value");
      options.root = resolve(value);
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else {
      throw new CheckError(`unknown argument "${arg}"`);
    }
  }
  if (!existsSync(options.root) || !statSync(options.root).isDirectory()) {
    throw new CheckError(`root is not a directory: ${options.root}`);
  }
  return options;
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`check-receipt-parity: ${error.message}\n`);
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    process.stdout.write(
      "usage: check-receipt-parity.mjs [--root <repo>] [--json] [--strict]\n" +
        "offline receipt-consistency & benchmark-backed skill-parity validator;\n" +
        "--strict exits 1 on any warning/drift as well as hard errors\n",
    );
    return;
  }

  const result = checkReceiptParity(options.root);
  const failed = !result.ok || (options.strict && result.warnings.length > 0);

  if (options.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: result.ok,
          checks: result.checks,
          errors: result.errors,
          warnings: result.warnings,
          findings: result.findings,
        },
        null,
        2,
      )}\n`,
    );
    process.exitCode = failed ? 1 : 0;
    return;
  }

  const rootLabel = relative(process.cwd(), options.root) || ".";
  process.stdout.write(`check-receipt-parity: root=${rootLabel} strict=${options.strict}\n`);
  for (const finding of result.findings) {
    const prefix = finding.severity === "error" ? "FAIL" : "WARN";
    process.stdout.write(`${prefix} ${finding.message}\n`);
  }
  process.stdout.write(
    `${failed ? "FAIL" : "PASS"}: ${result.checks} checks, ${result.errors.length} error(s), ` +
      `${result.warnings.length} warning(s)\n`,
  );
  process.exitCode = failed ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main();
}
