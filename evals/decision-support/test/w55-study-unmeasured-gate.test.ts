/**
 * W55 bind55 — study unmeasured gate regression test.
 *
 * Asserts the predeclared study artifacts (`protocol.json`, `timing-sheet.csv`,
 * `accessible-input-matrix.csv`) remain blank/unmeasured and pass the
 * `render.ts --check` render/validation invariants from inside the main
 * `evals/decision-support/test` suite.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  STUDY_PROTOCOL,
  TIMING_COLUMNS,
  createTimingSheetRows,
  evaluateAccessQualification,
  evaluateTimingSheet,
  parseCsv,
  parseTimingSheetCsv,
  renderAccessProtocolMarkdown,
  renderInputMatrixCsv,
  renderTimingSheetCsv,
  validateProtocol,
} from "../study/study.ts";

const studyDir = new URL("../study/", import.meta.url);

function camel(column: string): string {
  return column.replace(/_([a-z])/g, (_match, letter: string) =>
    letter.toUpperCase(),
  );
}

function readProtocolJson(): Record<string, unknown> {
  return JSON.parse(
    readFileSync(new URL("protocol.json", studyDir), "utf8"),
  ) as Record<string, unknown>;
}

describe("W55 study protocol stays unmeasured", () => {
  test("predeclared protocol has no outcomes, recruitment or live trials", () => {
    const protocol = readProtocolJson();
    expect(protocol.schema).toBe("cortex/access-study@1");
    expect(protocol.studyId).toBe("p55-study");
    expect(protocol.status).toBe("predeclared");
    expect(protocol.recruitmentStarted).toBe(false);
    expect(protocol.liveTrialsConducted).toBe(false);
    expect(protocol.outcomes).toEqual([]);
    expect(protocol.thresholds).toMatchObject({
      participantsRequired: 20,
      participantsCompleted: 18,
      citedRecallLimitSeconds: 300,
      correctionLimitSeconds: 600,
      wcag: "WCAG 2.2 AA",
      automatedChecksAloneSuffice: false,
      crossLanguageSeparate: true,
      countTimeoutsAndAbandoned: true,
    });
    expect(validateProtocol(STUDY_PROTOCOL)).toEqual([]);
  });

  test("timing sheet has 20 blank outcome rows (10 en / 10 de)", () => {
    const rows = parseTimingSheetCsv(
      readFileSync(new URL("timing-sheet.csv", studyDir), "utf8"),
    );
    expect(rows).toHaveLength(20);
    expect(rows.map((row) => row.participantId)).toEqual(
      Array.from(
        { length: 20 },
        (_, index) => `P${String(index + 1).padStart(2, "0")}`,
      ),
    );
    expect(rows.filter((row) => row.locale === "en")).toHaveLength(10);
    expect(rows.filter((row) => row.locale === "de")).toHaveLength(10);
    for (const row of rows) {
      for (const column of TIMING_COLUMNS.slice(2)) {
        const value =
          (row as unknown as Record<string, string>)[camel(column)] ?? "";
        expect(value).toBe("");
      }
    }
  });

  test("accessible input matrix has all 8 modes with blank status cells", () => {
    const records = parseCsv(
      readFileSync(new URL("accessible-input-matrix.csv", studyDir), "utf8"),
    );
    expect(records[0]).toEqual([
      "check_id",
      "mode",
      "wcag",
      "critical_tasks",
      "expectation",
      "evidence",
      "status",
    ]);
    const rows = records.slice(1).filter((record) => record.length > 1);
    expect(rows.map((row) => row[0])).toEqual([
      "keyboard",
      "nvda",
      "voiceover",
      "zoom-200",
      "reduced-motion",
      "locale-en",
      "locale-de",
      "cross-language",
    ]);
    expect(rows.every((row) => row[6] === "")).toBe(true);
  });

  test("render.ts invariants hold and qualification claim stays unmeasured", () => {
    expect(
      readFileSync(new URL("access-protocol.md", studyDir), "utf8"),
    ).toBe(renderAccessProtocolMarkdown(STUDY_PROTOCOL));
    expect(readFileSync(new URL("timing-sheet.csv", studyDir), "utf8")).toBe(
      renderTimingSheetCsv(STUDY_PROTOCOL),
    );
    expect(
      readFileSync(new URL("accessible-input-matrix.csv", studyDir), "utf8"),
    ).toBe(renderInputMatrixCsv(STUDY_PROTOCOL));

    const blankRows = createTimingSheetRows(STUDY_PROTOCOL);
    const timing = evaluateTimingSheet(blankRows, STUDY_PROTOCOL);
    expect(timing.status).toBe("unmeasured");
    expect(timing.completedBothWithinLimits).toBe(0);
    const qualification = evaluateAccessQualification(
      STUDY_PROTOCOL,
      blankRows,
    );
    expect(qualification.claim).toBe("unmeasured");
    expect(qualification.matrix).toEqual({ pass: 0, fail: 0, unmeasured: 8 });
  });
});
