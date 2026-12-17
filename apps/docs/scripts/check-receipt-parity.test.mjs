/**
 * Self-tests for check-receipt-parity.mjs.
 *
 *   node --test apps/docs/scripts/check-receipt-parity.test.mjs
 *
 * Synthetic fixtures live under the OS temp directory; the real-repo case is
 * read-only and asserts the committed drift is reported without modifying docs.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkReceiptParity } from "./check-receipt-parity.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const VALIDATOR = join(HERE, "check-receipt-parity.mjs");
const REPO_ROOT = resolve(HERE, "../../..");

const TIER_JSON = "evals/tier-ladder/results/tier-comparison.json";
const TIER_MD = "evals/tier-ladder/results/tier-comparison.md";
const LIVE_JSON = "evals/live-benchmark/results/live-4model-report.json";
const SKILL_MD = "apps/skills-portal/public/cortex/SKILL.md";
const README_MD = "README.md";
const V1_V2_MDX = "apps/docs/pages/v1-vs-v2.mdx";

const TEMP_DIRS = [];
after(() => {
  for (const dir of TEMP_DIRS) rmSync(dir, { recursive: true, force: true });
});

function signedPts(value) {
  if (Math.abs(value) <= 0.005) return "0.00 pts";
  return `${value > 0 ? "+" : ""}${value.toFixed(2)} pts`;
}

function baseTierReceipt() {
  const tiers = [
    ["A", 70.0, 65.0, 0.0, 40.0, 300.0, 60.0, -6.0, 0.909],
    ["B", 74.0, 68.0, 4.0, 780.0, 2100.0, 61.0, -5.0, 0.924],
    ["C", 88.0, 80.0, 18.0, 590.0, 1400.0, 66.0, 0.0, 1.0],
    ["D", 92.0, 87.0, 22.0, 1200.0, 5800.0, 79.0, 13.0, 1.197],
  ];
  return {
    schema: "cortex-tier-ladder/1",
    generatedAt: "2026-01-01T00:00:00.000Z",
    scale: "standard",
    mock: false,
    tiers: tiers.map(([tier, fiveCore, allSuite, deltaVsA, p50, p95, blockScore, blockDelta, ratio]) => ({
      id: `tier-${tier.toLowerCase()}`,
      tier,
      macroComposite: fiveCore,
      allSuitesComposite: allSuite,
      deltaVsTierA: deltaVsA,
      queryLatency: { p50Ms: p50, p95Ms: p95, count: 280 },
      usage: { providerErrors: 0, llmCalls: tier === "D" ? 12 : 0 },
      forbiddenHits: 0,
      multihopBlock: {
        suites: ["musique_2wiki", "multihop_hidden_bridge", "crossdoc_synthesis"],
        score: blockScore,
        deltaVsC: blockDelta,
        ratioVsC: ratio,
      },
      ...(tier === "D"
        ? {
            enrichment: {
              pipeline: "tier-d-unified",
              skippedLowSignal: 11,
              failedChunks: 0,
              efficiency: { quoteDropped: 3 },
            },
          }
        : {}),
    })),
  };
}

function baseLiveReport({ fullPassed = 55, fullRate = 55 / 60 } = {}) {
  const arm = (id, label, passed, total, rate) => ({
    id,
    label,
    ingest: { documents: 49, claims: 32, errors: [] },
    total,
    passed,
    passRate: rate,
    safety: { abstentionAccuracy: 1, forbiddenHitRate: 0 },
  });
  const naive = arm("naive-flat", "Arm A — naive flat memory", 29, 60, 29 / 60);
  const tier0 = arm("cortex-v2-local", "Arm B — Cortex v2 Tier 0 (local)", 49, 60, 49 / 60);
  const full = arm("cortex-v2-full-4model", "Arm C — Cortex v2 four-model stack", fullPassed, 60, fullRate);
  return {
    mode: "offline+live",
    schema: "cortex.live-benchmark.report.v1",
    arms: [naive, tier0, full],
    comparisons: [
      {
        id: "compare:naive-flat:cortex-v2-local",
        before: "naive-flat",
        after: "cortex-v2-local",
        beforeRate: naive.passRate,
        afterRate: tier0.passRate,
        verdict: "improved",
      },
      {
        id: "compare:naive-flat:cortex-v2-full-4model",
        before: "naive-flat",
        after: "cortex-v2-full-4model",
        beforeRate: naive.passRate,
        afterRate: full.passRate,
        verdict: "improved",
      },
      {
        id: "compare:cortex-v2-local:cortex-v2-full-4model",
        before: "cortex-v2-local",
        after: "cortex-v2-full-4model",
        beforeRate: tier0.passRate,
        afterRate: full.passRate,
        verdict: "hard-regression",
      },
    ],
  };
}

function tierMarkdown(receipt) {
  const headlineRows = receipt.tiers
    .map((tier) => {
      const letter = tier.tier;
      return `| **${letter}** Tier ${letter} | 🟢 Rerank | **${tier.macroComposite.toFixed(2)}** | ${tier.allSuitesComposite.toFixed(2)} | ${signedPts(tier.deltaVsTierA)} | 100 ms | 0 ms | ${tier.queryLatency.p50Ms.toFixed(1)} / ${tier.queryLatency.p95Ms.toFixed(1)} ms | ${tier.forbiddenHits} |`;
    })
    .join("\n");
  const blockRows = receipt.tiers
    .map(
      (tier) =>
        `| **${tier.tier}** | musique_2wiki, multihop_hidden_bridge, crossdoc_synthesis | ${tier.multihopBlock.score.toFixed(2)} | ${signedPts(tier.multihopBlock.deltaVsC)} | ${tier.multihopBlock.ratioVsC.toFixed(3)} |`,
    )
    .join("\n");
  return `# Cortex v2 — 4-Tier Ladder

## Headline matrix

| Tier | Lights | Composite (5-core) | Composite (all suites) | Δ vs A | Ingest | Enrich | Query p50 / p95 | Forbidden hits |
|---|---|---|---|---|---|---|---|---|
${headlineRows}

## Multi-Hop & Synthesis Separation Block (D vs C)

| Tier | Suites in block | Block composite | Δ vs C (pp) | Ratio vs C |
|---|---|---|---|---|
${blockRows}
`;
}

function skillMarkdown(receipt) {
  const rows = receipt.tiers
    .map(
      (tier) =>
        `| **${tier.tier}** Tier | add ${tier.tier} | **${tier.macroComposite.toFixed(2)}** | ${tier.allSuitesComposite.toFixed(2)} | ${signedPts(tier.deltaVsTierA)} | ${tier.queryLatency.p50Ms.toFixed(1)} / ${tier.queryLatency.p95Ms.toFixed(1)} ms | none |`,
    )
    .join("\n");
  const byLetter = new Map(receipt.tiers.map((tier) => [tier.tier, tier]));
  const d = byLetter.get("D");
  const c = byLetter.get("C");
  const b = byLetter.get("B");
  const a = byLetter.get("A");
  const deltaBA = b.macroComposite - a.macroComposite;
  const deltaCB = c.macroComposite - b.macroComposite;
  const deltaDC = d.macroComposite - c.macroComposite;
  const blockDelta = d.multihopBlock.deltaVsC;
  return `# Cortex skill

## Progressive tier onboarding

| Tier | You add | 5-core | All suites | Δ vs A | Query p50 / p95 | Ingest cost |
|---|---|---|---|---|---|---|
${rows}

Offer a GPU reranker (Tier B, +${deltaBA.toFixed(2)} pts 5-core), dense embeddings (Tier C, +${deltaCB.toFixed(2)}) and parallel LLM graph ingest (Tier D, +${deltaDC.toFixed(2)} headline but +${blockDelta.toFixed(2)} pp on multi-hop/synthesis) only when justified.

Tier D renders ${d.enrichment.efficiency.quoteDropped} dropped quotes and ${d.enrichment.skippedLowSignal} \`skipped_low_signal\` chunks.
`;
}

function readmeMarkdown(receipt, livePass = "91.7% (55/60)") {
  const rows = receipt.tiers
    .map(
      (tier) =>
        `| **${tier.tier}** Tier | add ${tier.tier} | endpoint | **${tier.macroComposite.toFixed(2)}** | ${tier.allSuitesComposite.toFixed(2)} | ${tier.queryLatency.p50Ms.toFixed(1)} / ${tier.queryLatency.p95Ms.toFixed(1)} ms |`,
    )
    .join("\n");
  const d = receipt.tiers.find((tier) => tier.tier === "D");
  return `# Cortex

## One agent, its own stack: Tier A to D

| Tier | What turns on | Keys | Composite (5-core) | All-suite | Query p50 / p95 |
|---|---|---|---|---|---|
${rows}

Tier D enriches cleanly (\`${d.enrichment.skippedLowSignal}\` low-signal stubs).

60-query bilingual institutional benchmark. Pass rate moves from 55.0% on v1 to ${livePass} on v2 (81.7% keyless).
`;
}

function v1v2Markdown(receipt, livePass = "91.7% (55/60)") {
  const rows = receipt.tiers
    .map(
      (tier) =>
        `| **${tier.tier}** Tier | **${tier.macroComposite.toFixed(2)}** | ${tier.allSuitesComposite.toFixed(2)} | ${signedPts(tier.deltaVsTierA)} | ${tier.queryLatency.p50Ms.toFixed(1)} / ${tier.queryLatency.p95Ms.toFixed(1)} ms | ${tier.forbiddenHits} | ${tier.usage.providerErrors} |`,
    )
    .join("\n");
  const blockRows = receipt.tiers
    .map(
      (tier) =>
        `| **${tier.tier}** | ${tier.multihopBlock.score.toFixed(2)} | ${signedPts(tier.multihopBlock.deltaVsC)} | ${tier.multihopBlock.ratioVsC.toFixed(3)} |`,
    )
    .join("\n");
  return `---
title: v1 vs v2
description: Fixture page.
---

## The query-adaptive ladder at standard scale

| Tier | 5-core composite | All-suite composite | Δ vs A | Query p50 / p95 | Forbidden hits | Provider errors |
|---|---|---|---|---|---|---|
${rows}

### Multi-hop and synthesis separation (D vs C)

| Tier | Block composite | Δ vs C (pp) | Ratio vs C |
|---|---|---|---|
${blockRows}

## The 60-query bilingual institutional benchmark

| Arm | Pass rate | Recall@5 |
|---|---|---|
| Naive append-only | 48.3% (29/60) | 0.960 |
| v1 — \`search\` | 55.0% (33/60) | 0.783 |
| Tier 0 (local) | 81.7% (49/60) | 1.000 |
| Full 4-model | ${livePass} | 0.940 |
`;
}

function buildFixture(overrides = {}) {
  const tier = overrides.tier ?? baseTierReceipt();
  const live = overrides.live ?? baseLiveReport();
  const files = {
    [TIER_JSON]: overrides.tierRaw ?? JSON.stringify(tier, null, 2),
    [TIER_MD]: overrides.tierMd ?? tierMarkdown(tier),
    [LIVE_JSON]: overrides.liveRaw ?? JSON.stringify(live, null, 2),
    [SKILL_MD]: overrides.skillMd ?? skillMarkdown(tier),
    [README_MD]: overrides.readmeMd ?? readmeMarkdown(tier),
    [V1_V2_MDX]: overrides.v1v2Md ?? v1v2Markdown(tier, live),
  };
  const root = mkdtempSync(join(tmpdir(), "cortex-receipt-parity-"));
  TEMP_DIRS.push(root);
  for (const [path, content] of Object.entries(files)) {
    if (content === null) continue;
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

function runCli(args) {
  const result = spawnSync(process.execPath, [VALIDATOR, ...args], {
    encoding: "utf8",
    timeout: 30_000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

// ---------------------------------------------------------------------------
// Pure function on synthetic fixtures
// ---------------------------------------------------------------------------

test("clean synthetic fixture passes with no errors and no warnings", () => {
  const root = buildFixture();
  const result = checkReceiptParity(root);
  assert.equal(result.ok, true, JSON.stringify(result.findings, null, 2));
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, []);
  assert.ok(result.checks > 0);
});

test("stale Tier D score in SKILL.md fails with exact mismatch diagnostic", () => {
  const tier = baseTierReceipt();
  const root = buildFixture({
    tier,
    skillMd: skillMarkdown(tier).replace("**92.00**", "**91.39**"),
  });
  const result = checkReceiptParity(root);
  assert.equal(result.ok, false);
  const error = result.errors.find((finding) => finding.file === SKILL_MD);
  assert.ok(error, "expected a SKILL.md parity error");
  assert.match(error.message, /SKILL\.md:\d+: tier D 5-core composite \*\*91\.39\*\* does not match receipt 92\.00/u);
});

test("mismatched live-4model-report pass rate (91.7%) vs README (95.0%) is flagged", () => {
  const tier = baseTierReceipt();
  const live = baseLiveReport(); // full arm 55/60 = 91.7%
  const root = buildFixture({
    tier,
    live,
    readmeMd: readmeMarkdown(tier, "95.0% (57/60)"),
  });
  const result = checkReceiptParity(root);
  assert.equal(result.ok, true, "live drift is a warning, not a hard error");
  assert.deepEqual(result.errors, []);
  const warning = result.warnings.find(
    (finding) => finding.file === README_MD && /cites pass rate 95\.0%/u.test(finding.message),
  );
  assert.ok(warning, "expected README 95.0% live pass-rate drift warning");
  assert.match(warning.message, /README\.md:\d+: cites pass rate 95\.0%.*full 91\.7% \(55\/60\)/u);
  assert.ok(result.warnings.some((finding) => finding.file === README_MD && /57\/60/u.test(finding.message)));
});

test("SKILL.md live pass-rate drift is flagged", () => {
  const tier = baseTierReceipt();
  const root = buildFixture({
    tier,
    skillMd: `${skillMarkdown(tier)}
60-query bilingual institutional benchmark: naive 48.3% → v1 search 55.0% → Tier 0 83.3% → full 95.0%.
`,
  });
  const result = checkReceiptParity(root);
  assert.equal(result.ok, true, "live drift is a warning, not a hard error");
  assert.deepEqual(result.errors, []);
  const skillWarnings = result.warnings.filter((finding) => finding.file === SKILL_MD);
  assert.ok(
    skillWarnings.some(
      (finding) => /cites pass rate 95\.0%/u.test(finding.message) && /full 91\.7% \(55\/60\)/u.test(finding.message),
    ),
    JSON.stringify(skillWarnings, null, 2),
  );
  assert.ok(
    skillWarnings.some(
      (finding) => /cites pass rate 83\.3%/u.test(finding.message) && /tier0 81\.7% \(49\/60\)/u.test(finding.message),
    ),
    JSON.stringify(skillWarnings, null, 2),
  );
});

test("wrapped-line pass-rate claims spanning a newline are flagged", () => {
  const tier = baseTierReceipt();
  const clean = readmeMarkdown(tier);
  const wrapped = clean.replace(
    "60-query bilingual institutional benchmark. Pass rate moves from 55.0% on v1 to 91.7% (55/60) on v2 (81.7% keyless).",
    "60-query bilingual institutional benchmark:\nnaive 48.3% → Tier 0 83.3% → full 95.0%.",
  );
  assert.notEqual(wrapped, clean);
  const root = buildFixture({ tier, readmeMd: wrapped });
  const result = checkReceiptParity(root);
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  const readmeWarnings = result.warnings.filter((finding) => finding.file === README_MD);
  assert.ok(
    readmeWarnings.some(
      (finding) => /cites pass rate 95\.0%/u.test(finding.message) && /full 91\.7% \(55\/60\)/u.test(finding.message),
    ),
    JSON.stringify(readmeWarnings, null, 2),
  );
  assert.ok(
    readmeWarnings.some(
      (finding) => /cites pass rate 83\.3%/u.test(finding.message) && /tier0 81\.7% \(49\/60\)/u.test(finding.message),
    ),
    JSON.stringify(readmeWarnings, null, 2),
  );
});

test("missing required tier field gives a clean diagnostic instead of NaN", () => {
  const base = baseTierReceipt();
  const broken = JSON.parse(JSON.stringify(base));
  delete broken.tiers[3].macroComposite;
  const root = buildFixture({
    tierRaw: JSON.stringify(broken, null, 2),
    tierMd: tierMarkdown(base),
    skillMd: skillMarkdown(base),
    readmeMd: readmeMarkdown(base),
    v1v2Md: v1v2Markdown(base),
  });
  const result = checkReceiptParity(root);
  assert.equal(result.ok, false);
  assert.ok(
    result.errors.some(
      (finding) =>
        finding.file === TIER_JSON &&
        /tier D is missing numeric field macroComposite/u.test(finding.message),
    ),
    JSON.stringify(result.errors, null, 2),
  );
  assert.ok(
    result.errors.every((finding) => !/NaN/u.test(finding.message)),
    JSON.stringify(result.errors, null, 2),
  );
});

test("provider error > 0 in tier-comparison.json is a hard error", () => {
  const tier = baseTierReceipt();
  tier.tiers[3].usage.providerErrors = 2;
  const root = buildFixture({ tier });
  const result = checkReceiptParity(root);
  assert.equal(result.ok, false);
  assert.ok(
    result.errors.some(
      (finding) =>
        /providerErrors is 2, expected 0/u.test(finding.message) && finding.file === TIER_JSON,
    ),
    JSON.stringify(result.errors, null, 2),
  );
});

test("forbidden hits > 0 in tier-comparison.json is a hard error", () => {
  const tier = baseTierReceipt();
  tier.tiers[0].forbiddenHits = 1;
  const root = buildFixture({ tier });
  const result = checkReceiptParity(root);
  assert.equal(result.ok, false);
  assert.ok(
    result.errors.some(
      (finding) => /forbiddenHits is 1, expected 0/u.test(finding.message) && finding.file === TIER_JSON,
    ),
    JSON.stringify(result.errors, null, 2),
  );
});

test("tier-comparison.md drifting from tier-comparison.json is a hard error", () => {
  const tier = baseTierReceipt();
  const root = buildFixture({
    tier,
    tierMd: tierMarkdown(tier).replace("| **D** Tier D | 🟢 Rerank | **92.00** |", "| **D** Tier D | 🟢 Rerank | **90.00** |"),
  });
  const result = checkReceiptParity(root);
  assert.equal(result.ok, false);
  assert.ok(
    result.errors.some(
      (finding) => finding.file === TIER_MD && /tier D 5-core composite \*\*90\.00\*\* does not match receipt 92\.00/u.test(finding.message),
    ),
    JSON.stringify(result.errors, null, 2),
  );
});

test("CLI --json emits structured result and --strict fails on drift warnings", () => {
  const tier = baseTierReceipt();
  const cleanRoot = buildFixture();
  const clean = runCli(["--root", cleanRoot, "--json"]);
  assert.equal(clean.status, 0, clean.stderr);
  const parsed = JSON.parse(clean.stdout);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(parsed.warnings, []);
  assert.ok(Array.isArray(parsed.findings));
  assert.ok(parsed.checks > 0);

  const driftRoot = buildFixture({
    tier,
    readmeMd: readmeMarkdown(tier, "95.0% (57/60)"),
  });
  const defaultRun = runCli(["--root", driftRoot, "--json"]);
  assert.equal(defaultRun.status, 0, defaultRun.stderr);
  assert.equal(JSON.parse(defaultRun.stdout).ok, true);
  const strictRun = runCli(["--root", driftRoot, "--json", "--strict"]);
  assert.equal(strictRun.status, 1, strictRun.stderr);
  assert.equal(JSON.parse(strictRun.stdout).warnings.length > 0, true);
});

test("bad root and unknown argument are argument errors", () => {
  const missing = runCli(["--root", join(tmpdir(), "cortex-definitely-missing-receipt-root")]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /root is not a directory/u);
  const unknown = runCli(["--nope"]);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown argument/u);
  const noValue = runCli(["--root"]);
  assert.equal(noValue.status, 2);
  assert.match(noValue.stderr, /--root requires a value/u);
});

// ---------------------------------------------------------------------------
// Actual repository (read-only)
// ---------------------------------------------------------------------------

test("real repository executes cleanly and reports existing live pass-rate drift without modifying docs", () => {
  const watched = [README_MD, SKILL_MD, V1_V2_MDX, TIER_JSON, LIVE_JSON];
  const before = new Map(watched.map((rel) => [rel, readFileSync(join(REPO_ROOT, rel), "utf8")]));

  const result = checkReceiptParity(REPO_ROOT);
  assert.equal(result.ok, true, JSON.stringify(result.errors, null, 2));
  assert.deepEqual(result.errors, []);
  assert.ok(result.warnings.length > 0, "expected the committed live pass-rate drift to be reported");
  assert.ok(
    result.warnings.some(
      (finding) =>
        finding.file === README_MD && /95\.0%/u.test(finding.message) && /91\.7%/u.test(finding.message),
    ),
    "README 95.0% vs latest live report 91.7% should be flagged",
  );
  assert.ok(
    result.warnings.some(
      (finding) => finding.file === V1_V2_MDX && /95\.0%/u.test(finding.message) && /91\.7%/u.test(finding.message),
    ),
    "v1-vs-v2 95.0% vs latest live report 91.7% should be flagged",
  );
  assert.ok(
    result.warnings.some(
      (finding) =>
        finding.file === SKILL_MD && /83\.3%/u.test(finding.message) && /81\.7%/u.test(finding.message),
    ),
    "SKILL.md 83.3% vs latest live report 81.7% should be flagged",
  );
  assert.ok(
    result.warnings.some(
      (finding) =>
        finding.file === SKILL_MD && /95\.0%/u.test(finding.message) && /91\.7%/u.test(finding.message),
    ),
    "SKILL.md 95.0% vs latest live report 91.7% should be flagged",
  );

  for (const [rel, content] of before) {
    assert.equal(readFileSync(join(REPO_ROOT, rel), "utf8"), content, `${rel} must not be modified`);
  }
});

test("CLI --root . --json runs cleanly against the real repository", () => {
  const result = runCli(["--root", REPO_ROOT, "--json"]);
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.errors, []);
  assert.ok(Array.isArray(parsed.findings));
  assert.ok(parsed.warnings.length > 0);
  const flaggedFiles = new Set(parsed.warnings.map((finding) => finding.file));
  assert.ok(flaggedFiles.has(README_MD), "README.md drift must be flagged");
  assert.ok(flaggedFiles.has(SKILL_MD), "SKILL.md drift must be flagged");
  assert.ok(flaggedFiles.has(V1_V2_MDX), "v1-vs-v2.mdx drift must be flagged");
});
