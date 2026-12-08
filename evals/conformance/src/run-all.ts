/**
 * Runs every conformance suite and returns one combined summary.
 */

import { runAcceptance20 } from "./acceptance-20.ts";
import { runDeletion13 } from "./deletion-13.ts";
import { runPoisoning } from "./poisoning.ts";
import type { SuiteReport } from "./_harness.ts";

export interface ConformanceSummary {
  generatedAt: string;
  suites: SuiteReport[];
  totals: {
    suites: number;
    tests: number;
    passed: number;
    positiveControls: number;
    positiveControlsPassed: number;
  };
}

export async function runAllSuites(): Promise<ConformanceSummary> {
  const suites = [await runDeletion13(), await runAcceptance20(), await runPoisoning()];
  return {
    generatedAt: new Date().toISOString(),
    suites,
    totals: {
      suites: suites.length,
      tests: suites.reduce((sum, suite) => sum + suite.total, 0),
      passed: suites.reduce((sum, suite) => sum + suite.passed, 0),
      positiveControls: suites.reduce((sum, suite) => sum + suite.positiveControls, 0),
      positiveControlsPassed: suites.reduce((sum, suite) => sum + suite.positiveControlsPassed, 0),
    },
  };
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
  return lines.join("\n");
}

if (import.meta.main) {
  const summary = await runAllSuites();
  console.log(renderConformanceMarkdown(summary));
  const failures = summary.suites.flatMap((suite) => suite.checks.filter((entry) => !entry.passed));
  if (failures.length > 0) {
    console.error("\nFailures:");
    for (const failure of failures) console.error(`- ${failure.id}: ${failure.detail}`);
    process.exitCode = 1;
  }
}
