import { describe, expect, test } from "bun:test";

import type { Check, SuiteReport } from "../src/_harness.ts";
import { renderConformanceMarkdown, type ConformanceSummary } from "../src/run-all.ts";

function makeSuite(name: string, checks: Check[]): SuiteReport {
  const withControl = checks.filter((entry) => entry.positiveControl);
  return {
    suite: name,
    total: checks.length,
    passed: checks.filter((entry) => entry.passed).length,
    negativePassed: checks.filter((entry) => entry.negativePassed).length,
    positiveControls: withControl.length,
    positiveControlsPassed: withControl.filter((entry) => entry.positiveControl?.passed).length,
    checks,
  };
}

const passingControl: Check = {
  id: "render.passing_control",
  passed: true,
  negativePassed: true,
  detail: "negative half holds",
  positiveControl: { id: "render.passing_control.positive_control", passed: true, detail: "twinned control holds" },
};

const failingControl: Check = {
  id: "render.failing_control",
  passed: false,
  negativePassed: true,
  detail: "negative half holds but the control does not",
  positiveControl: { id: "render.failing_control.positive_control", passed: false, detail: "control is broken" },
};

const noControl: Check = {
  id: "render.no_control",
  passed: true,
  negativePassed: true,
  detail: "a check that never declares a control",
};

const summary: ConformanceSummary = {
  generatedAt: "2026-12-12T00:00:00.000Z",
  suites: [makeSuite("synthetic-core", [passingControl, failingControl, noControl])],
  multiScope: makeSuite("multi-scope", [passingControl]),
  totals: {
    suites: 1,
    tests: 3,
    passed: 2,
    positiveControls: 2,
    positiveControlsPassed: 1,
  },
  multiScopeTotals: {
    tests: 1,
    passed: 1,
    positiveControls: 1,
    positiveControlsPassed: 1,
  },
};

/**
 * Reads the `Control` cell of every rendered per-check row, keyed by check id.
 * Returns an empty entry when the renderer emits no Control column at all, so
 * the assertions below fail red instead of crashing.
 */
function controlCells(markdown: string): Map<string, string> {
  const cells = new Map<string, string>();
  for (const line of markdown.split("\n")) {
    const match = /^\|\s*`([^`]+)`\s*\|\s*([A-Z]+)\s*\|\s*([^|]+?)\s*\|/.exec(line);
    if (match?.[1] !== undefined && match[2] !== undefined && match[3] !== undefined) {
      cells.set(match[1], match[3].trim());
    }
  }
  return cells;
}

describe("conformance report rendering", () => {
  test("a passing positive control is never rendered as FAIL", () => {
    const markdown = renderConformanceMarkdown(summary);
    const cells = controlCells(markdown);

    expect(cells.get("render.passing_control")).toBe("PASS");
    expect(cells.get("render.failing_control")).toBe("FAIL");
    // A check with no declared control is `n/a`, not a spurious FAIL.
    expect(cells.get("render.no_control")).toBe("n/a");

    for (const line of markdown.split("\n")) {
      if (!line.startsWith("| `render.")) continue;
      const check = summary.suites
        .flatMap((suite) => suite.checks)
        .find((entry) => line.includes(`\`${entry.id}\``));
      if (check?.positiveControl?.passed === true) {
        expect(line).not.toContain("| FAIL |");
      }
    }
  });

  test("frozen core total stays separate from the multi-scope summary", () => {
    const markdown = renderConformanceMarkdown(summary);
    expect(markdown).toContain("| **total** | **2** | **3** | **1/2** |");
    expect(markdown).toContain("multi-scope");
    expect(markdown).toContain("1/1");
    expect(controlCells(markdown).get("render.passing_control")).toBe("PASS");
  });
});
