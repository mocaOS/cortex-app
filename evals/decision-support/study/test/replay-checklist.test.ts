import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  TIMING_COLUMNS,
  parseCsv,
  parseTimingSheetCsv,
  type TimingRow,
} from "../study.ts";

const studyDir = new URL("../", import.meta.url);
const checklist = readFileSync(new URL("REPLAY-CHECKLIST.md", studyDir), "utf8");
const protocol = JSON.parse(
  readFileSync(new URL("protocol.json", studyDir), "utf8"),
) as {
  schema: string;
  studyId: string;
  status: string;
  recruitmentStarted: boolean;
  liveTrialsConducted: boolean;
  outcomes: unknown[];
  thresholds: {
    wcag: string;
    automatedChecksAloneSuffice: boolean;
    crossLanguageSeparate: boolean;
    countTimeoutsAndAbandoned: boolean;
  };
};

const UNMEASURED_GATES = [
  "participantStudy",
  "nvda",
  "voiceOver",
  "zoom200",
  "reducedMotion",
  "wcag22AA",
  "independentExternalReplication",
  "archiveApply",
] as const;

function timingCell(row: TimingRow, column: string): string {
  const camel = column.replace(/_([a-z])/g, (_match, letter: string) =>
    letter.toUpperCase(),
  );
  return (row as unknown as Record<string, string>)[camel] ?? "";
}

describe("Wave 55 replay checklist guards", () => {
  test("predeclared protocol and blank timing/matrix artifacts stay untouched", () => {
    expect(protocol.schema).toBe("cortex/access-study@1");
    expect(protocol.studyId).toBe("p55-study");
    expect(protocol.status).toBe("predeclared");
    expect(protocol.recruitmentStarted).toBe(false);
    expect(protocol.liveTrialsConducted).toBe(false);
    expect(protocol.outcomes).toEqual([]);
    expect(protocol.thresholds).toMatchObject({
      wcag: "WCAG 2.2 AA",
      automatedChecksAloneSuffice: false,
      crossLanguageSeparate: true,
      countTimeoutsAndAbandoned: true,
    });

    const timingRows = parseTimingSheetCsv(
      readFileSync(new URL("timing-sheet.csv", studyDir), "utf8"),
    );
    expect(timingRows).toHaveLength(20);
    expect(timingRows.map((row) => row.participantId)).toEqual(
      Array.from({ length: 20 }, (_, index) => `P${String(index + 1).padStart(2, "0")}`),
    );
    expect(timingRows.filter((row) => row.locale === "en")).toHaveLength(10);
    expect(timingRows.filter((row) => row.locale === "de")).toHaveLength(10);
    for (const row of timingRows) {
      for (const column of TIMING_COLUMNS.slice(2)) {
        expect(timingCell(row, column)).toBe("");
      }
    }

    const matrix = parseCsv(
      readFileSync(new URL("accessible-input-matrix.csv", studyDir), "utf8"),
    );
    expect(matrix[0]).toEqual([
      "check_id",
      "mode",
      "wcag",
      "critical_tasks",
      "expectation",
      "evidence",
      "status",
    ]);
    const matrixRows = matrix.slice(1).filter((record) => record.length > 1);
    expect(matrixRows).toHaveLength(8);
    expect(matrixRows.every((row) => row[6] === "")).toBe(true);
  });

  test("checklist covers installation, restore/reopen, accessibility and field-study sections with explicit unmeasured gates", () => {
    expect(checklist).toContain("## Installation checklist");
    expect(checklist).toContain("## Restore / Reopen checklist");
    expect(checklist).toContain(
      "## Accessibility checklist (automated vs pending manual AT)",
    );
    expect(checklist).toContain("## Field-Study Readiness checklist");
    expect(checklist).toContain(
      "local deterministic replay only; human, assistive-technology, and external qualifications remain unmeasured",
    );
    expect(checklist).toContain("2424b875a75a032335e465ea228a38b2413d71fc");
    expect(checklist).toContain("`unmeasured`");

    const lines = checklist.split("\n");
    for (const gate of UNMEASURED_GATES) {
      expect(
        lines.some(
          (line) => line.includes(`\`${gate}\``) && line.includes("`unmeasured`"),
        ),
      ).toBe(true);
    }

    for (const measurement of [
      "138.5 ms",
      "181.7 ms",
      "10.17 ms",
      "4.97 ms",
      "3.70 ms",
      "0.81 ms",
      "243.8 ms",
      "249.4 ms",
      "716,285 bytes",
      "716,846 bytes",
      "786,432 bytes",
      "3 GET requests",
      "15 walkthrough events",
      "14 tests, 752 expectations",
      "14 tests, 948 expectations",
      "14 tests, 820 expectations",
      "113.5 ms",
      "99.3 ms",
      "8 listed omissions",
    ]) {
      expect(checklist).toContain(measurement);
    }
  });

  test("checklist never claims WCAG conformance, human completion, live AT pass or external replication", () => {
    const forbidden: RegExp[] = [
      /WCAG\s*2\.2\s*AA\s+conformance\s+(?:is\s+)?(?:confirmed|achieved|met|passed|pass)/iu,
      /\b(?:conforms?|compliant)\s+(?:with|to)\s+WCAG\s*2\.2\s*AA\b/iu,
      /\bmeets?\s+WCAG\s*2\.2\s*AA\b/iu,
      /\b(?:18|19|20)\s*(?:\/|of)\s*20\s+(?:new\s+)?participants\s+(?:completed|passed)/iu,
      /\bhuman\s+(?:participants?|timings?|ratings?|completion)\s+(?:complete|completed|passed|pass|verified|confirmed)\b/iu,
      /\blive\s+(?:NVDA|VoiceOver|JAWS)\b[^\n]{0,60}\b(?:pass(?:ed)?|verified|confirmed)\b/iu,
      /\b(?:NVDA|VoiceOver|JAWS)\b[^\n]{0,60}\b(?:pass(?:ed)?|verified|confirmed)\b/iu,
      /\bindependent(?:ly)?\s+(?:external\s+)?replication\s+(?:pass(?:ed)?|complete|completed|verified|confirmed)\b/iu,
      /\bexternal\s+replication\s+(?:pass(?:ed)?|complete|completed|verified|confirmed)\b/iu,
      /\barchive\s+apply\s+(?:pass(?:ed)?|complete|completed|verified|confirmed|supported)\b/iu,
      /\ball\s+critical\s+tasks\s+pass\b/iu,
    ];
    for (const pattern of forbidden) {
      expect(checklist).not.toMatch(pattern);
    }
    for (const line of checklist.split("\n")) {
      if (line.includes("WCAG 2.2 AA")) {
        expect(line).toMatch(/unmeasured|no |not |never|required|manual|automated|boundary/iu);
      }
    }
  });

  test("checklist references only verified local commands", () => {
    const blocks = [...checklist.matchAll(/```[^\n]*\n([\s\S]*?)```/gu)].map(
      (match) => match[1] ?? "",
    );
    expect(blocks.length).toBeGreaterThan(0);
    const commandLines = blocks
      .flatMap((block) => block.split("\n"))
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const allowedPrefixes = [
      "R=",
      "mkdir -p ",
      "env -i ",
      "bun --no-env-file ",
      "git diff --check ",
    ];
    for (const line of commandLines) {
      expect(allowedPrefixes.some((prefix) => line.startsWith(prefix))).toBe(true);
      expect(line).not.toMatch(
        /\b(?:curl|wget|npm|npx|pip|bun install)\b|https?:\/\//iu,
      );
    }
    expect(commandLines.some((line) => line.startsWith("env -i "))).toBe(true);
    expect(commandLines.some((line) => line.includes("HOME=\"$R/home\""))).toBe(true);
    expect(commandLines.some((line) => line.includes("TMPDIR=\"$R/tmp\""))).toBe(true);

    for (const command of [
      "bun --no-env-file run evals/decision-support/study/render.ts --check",
      "bun --no-env-file test evals/decision-support/study/test",
      "bun --no-env-file test packages/core/test/a12-resolution-engine.test.ts",
      "bun --no-env-file test evals/e2e/test/w53-workshop-e2e.test.ts",
      "bun --no-env-file test evals/e2e/test/w54-real-continuity-e2e.test.ts",
      "bun --no-env-file test evals/e2e/test/w53-workshop-e2e.test.ts apps/inspector/test/a19-workshop-dom.test.ts",
      "bun --no-env-file test evals/e2e/test/w53-workshop-e2e.test.ts evals/e2e/test/w54-real-continuity-e2e.test.ts apps/inspector/test/a19-workshop-dom.test.ts",
      "bun --no-env-file run typecheck",
      "git diff --check 2424b875a75a032335e465ea228a38b2413d71fc",
      "bun --no-env-file packages/cli/src/bin.ts init --json",
      "bun --no-env-file packages/cli/src/bin.ts record",
      "bun --no-env-file packages/cli/src/bin.ts recall",
      "bun --no-env-file packages/cli/src/bin.ts showcase --workshop --lang en --json --cleanup",
      "bun --no-env-file packages/cli/src/bin.ts showcase --workshop --lang de --json --cleanup",
      "bun --no-env-file packages/cli/src/bin.ts archive-preview",
      "bun --no-env-file packages/cli/src/bin.ts archive-preview --apply",
    ]) {
      expect(checklist).toContain(command);
    }
    for (const forbidden of [
      "bun install",
      "npm install",
      "npx ",
      "pip install",
      "curl ",
      "wget ",
    ]) {
      expect(checklist.toLowerCase()).not.toContain(forbidden);
    }
  });
});
