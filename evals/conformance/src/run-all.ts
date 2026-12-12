/**
 * Runs every conformance suite and returns one combined summary.
 *
 * The frozen `41/41` core total covers deletion-13, acceptance-20 and
 * poisoning-8. The nine paired multi-scope conformance checks run and report in
 * a separate section so the frozen core total stays comparable across
 * revisions.
 */

import { runAcceptance20 } from "./acceptance-20.ts";
import { runDeletion13 } from "./deletion-13.ts";
import { runMultiScopeConformance } from "./multi-scope.ts";
import { runPoisoning } from "./poisoning.ts";
import type { Check, SuiteReport } from "./_harness.ts";

export interface ConformanceTotals {
  suites: number;
  tests: number;
  passed: number;
  positiveControls: number;
  positiveControlsPassed: number;
}

export interface ConformanceSummary {
  generatedAt: string;
  /** Frozen core suites: deletion-13, acceptance-20, poisoning-8 (41/41). */
  suites: SuiteReport[];
  /** Paired multi-scope checks, reported separately from the frozen core. */
  multiScope: SuiteReport;
  totals: ConformanceTotals;
  multiScopeTotals: Omit<ConformanceTotals, "suites">;
}

function totalsOf(suites: SuiteReport[]): ConformanceTotals {
  return {
    suites: suites.length,
    tests: suites.reduce((sum, suite) => sum + suite.total, 0),
    passed: suites.reduce((sum, suite) => sum + suite.passed, 0),
    positiveControls: suites.reduce((sum, suite) => sum + suite.positiveControls, 0),
    positiveControlsPassed: suites.reduce((sum, suite) => sum + suite.positiveControlsPassed, 0),
  };
}

export async function runAllSuites(): Promise<ConformanceSummary> {
  const suites = [await runDeletion13(), await runAcceptance20(), await runPoisoning()];
  const multiScope = await runMultiScopeConformance();
  const multiScopeTotals = totalsOf([multiScope]);
  return {
    generatedAt: new Date().toISOString(),
    suites,
    multiScope,
    totals: totalsOf(suites),
    multiScopeTotals: {
      tests: multiScopeTotals.tests,
      passed: multiScopeTotals.passed,
      positiveControls: multiScopeTotals.positiveControls,
      positiveControlsPassed: multiScopeTotals.positiveControlsPassed,
    },
  };
}

/**
 * `PASS`/`FAIL` mirrors the control's own verdict; a check that declares no
 * control renders `n/a` rather than a misleading `FAIL`.
 */
function controlCell(entry: Check): string {
  if (!entry.positiveControl) return "n/a";
  return entry.positiveControl.passed ? "PASS" : "FAIL";
}

function escapeCell(value: string): string {
  return value.replaceAll("|", "\\|");
}

function renderCheckTable(suite: SuiteReport): string[] {
  const lines = ["| Check | Status | Control | Detail |", "| --- | --- | --- | --- |"];
  for (const entry of suite.checks) {
    lines.push(
      `| \`${entry.id}\` | ${entry.passed ? "PASS" : "FAIL"} | ${controlCell(entry)} | ${escapeCell(entry.detail)} |`,
    );
  }
  return lines;
}

function suiteHeading(suite: SuiteReport): string {
  return `## ${suite.suite} (${suite.passed}/${suite.total}, positive controls ${suite.positiveControlsPassed}/${suite.positiveControls})`;
}

export function renderConformanceMarkdown(summary: ConformanceSummary): string {
  const lines = [
    "| Suite | Passed | Total | Positive controls |",
    "| --- | ---: | ---: | ---: |",
    ...summary.suites.map(
      (suite) =>
        `| ${suite.suite} | ${suite.passed} | ${suite.total} | ${suite.positiveControlsPassed}/${suite.positiveControls} |`,
    ),
    `| **total** | **${summary.totals.passed}** | **${summary.totals.tests}** | **${summary.totals.positiveControlsPassed}/${summary.totals.positiveControls}** |`,
  ];
  for (const suite of summary.suites) {
    lines.push("");
    lines.push(suiteHeading(suite));
    lines.push("");
    lines.push(...renderCheckTable(suite));
  }
  lines.push("");
  lines.push(
    `## multi-scope (${summary.multiScope.passed}/${summary.multiScope.total}, positive controls ${summary.multiScope.positiveControlsPassed}/${summary.multiScope.positiveControls})`,
  );
  lines.push("");
  lines.push(
    `Reported separately from the frozen ${summary.totals.tests}/${summary.totals.tests} core total: ${summary.multiScopeTotals.passed}/${summary.multiScopeTotals.tests} paired multi-scope checks, ${summary.multiScopeTotals.positiveControlsPassed}/${summary.multiScopeTotals.positiveControls} controls.`,
  );
  lines.push("");
  lines.push(...renderCheckTable(summary.multiScope));
  return lines.join("\n");
}

if (import.meta.main) {
  const summary = await runAllSuites();
  console.log(renderConformanceMarkdown(summary));
  const failures = [...summary.suites, summary.multiScope].flatMap((suite) =>
    suite.checks.filter((entry) => !entry.passed),
  );
  if (failures.length > 0) {
    console.error("\nFailures:");
    for (const failure of failures) console.error(`- ${failure.id}: ${failure.detail}`);
    process.exitCode = 1;
  }
}
