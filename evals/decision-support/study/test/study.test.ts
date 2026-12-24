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
  type StudyProtocol,
  type TimingRow,
} from "../study.ts";

const BASE_MS = Date.parse("2026-12-23T09:00:00.000Z");

function isoAt(seconds: number): string {
  return new Date(BASE_MS + seconds * 1000).toISOString();
}

function cloneProtocol(): StudyProtocol {
  return JSON.parse(JSON.stringify(STUDY_PROTOCOL)) as StudyProtocol;
}

function passedMatrixProtocol(): StudyProtocol {
  const protocol = cloneProtocol();
  protocol.inputMatrix = protocol.inputMatrix.map((row) => ({ ...row, status: "pass" }));
  return protocol;
}

function filledRow(
  protocol: StudyProtocol,
  index: number,
  overrides: Partial<TimingRow> = {},
  t1Seconds = 240,
  t2Seconds = 510,
): TimingRow {
  const template = createTimingSheetRows(protocol)[index]!;
  return {
    ...template,
    citedRecallCleanStartConfirmed: "true",
    citedRecallStartUtc: isoAt(0),
    citedRecallEndUtc: isoAt(t1Seconds),
    citedRecallSeconds: String(t1Seconds),
    citedRecallCompleted: "true",
    citedRecallCitationVerified: "true",
    correctionCleanStartConfirmed: "true",
    correctionStartUtc: isoAt(1000),
    correctionEndUtc: isoAt(1000 + t2Seconds),
    correctionSeconds: String(t2Seconds),
    correctionCompleted: "true",
    correctionPreviewCancelVerified: "true",
    correctionEffectVerified: "true",
    bothWithinLimits: "true",
    moderatorNudges: "0",
    protocolDeviation: "",
    unfinishedTasks: "",
    notes: "",
    ...overrides,
  };
}

function timingRowsWithFailures(protocol: StudyProtocol): TimingRow[] {
  const rows = createTimingSheetRows(protocol);
  const filled: TimingRow[] = [];
  for (let index = 0; index < 18; index += 1) {
    filled.push(filledRow(protocol, index));
  }
  filled.push(
    filledRow(
      protocol,
      18,
      { bothWithinLimits: "false", unfinishedTasks: "Task 1 exceeded five minutes" },
      301,
      510,
    ),
  );
  filled.push(
    filledRow(
      protocol,
      19,
      { bothWithinLimits: "false", unfinishedTasks: "Task 2 exceeded ten minutes" },
      240,
      601,
    ),
  );
  return filled;
}

function normalizeRow(row: TimingRow, expected: TimingRow): TimingRow {
  return { ...expected, ...row };
}

function codesFor(mutate: (protocol: StudyProtocol) => void): string[] {
  const protocol = cloneProtocol();
  mutate(protocol);
  return validateProtocol(protocol).map((finding) => finding.code);
}

const artifactDir = new URL("../", import.meta.url);

describe("predeclared protocol and artifacts", () => {
  test("canonical protocol validates cleanly and leaves outcomes empty", () => {
    expect(validateProtocol(STUDY_PROTOCOL)).toEqual([]);
    expect(STUDY_PROTOCOL.outcomes).toEqual([]);
    expect(STUDY_PROTOCOL.recruitmentStarted).toBe(false);
    expect(STUDY_PROTOCOL.liveTrialsConducted).toBe(false);
    expect(STUDY_PROTOCOL.thresholds).toMatchObject({
      participantsRequired: 20,
      participantsCompleted: 18,
      citedRecallLimitSeconds: 300,
      correctionLimitSeconds: 600,
      wcag: "WCAG 2.2 AA",
      automatedChecksAloneSuffice: false,
      crossLanguageSeparate: true,
      countTimeoutsAndAbandoned: true,
    });
  });

  test("rendered protocol, timing sheet and input matrix match checked-in files", () => {
    expect(readFileSync(new URL("access-protocol.md", artifactDir), "utf8")).toBe(
      renderAccessProtocolMarkdown(STUDY_PROTOCOL),
    );
    expect(readFileSync(new URL("timing-sheet.csv", artifactDir), "utf8")).toBe(
      renderTimingSheetCsv(STUDY_PROTOCOL),
    );
    expect(readFileSync(new URL("accessible-input-matrix.csv", artifactDir), "utf8")).toBe(
      renderInputMatrixCsv(STUDY_PROTOCOL),
    );
  });

  test("timing sheet has 20 blank rows with 10 en and 10 de", () => {
    const csv = readFileSync(new URL("timing-sheet.csv", artifactDir), "utf8");
    const rows = parseTimingSheetCsv(csv);
    expect(rows).toHaveLength(20);
    expect(rows.map((row) => row.participantId)).toEqual(
      Array.from({ length: 20 }, (_, i) => `P${String(i + 1).padStart(2, "0")}`),
    );
    expect(rows.filter((row) => row.locale === "en")).toHaveLength(10);
    expect(rows.filter((row) => row.locale === "de")).toHaveLength(10);
    for (const row of rows) {
      const outcomes = TIMING_COLUMNS.slice(2).map(
        (column) => (row as unknown as Record<string, string>)[camel(column)] ?? "",
      );
      expect(outcomes.every((value) => value === "")).toBe(true);
    }
  });

  test("accessible input matrix covers every required mode and stays blank", () => {
    const csv = readFileSync(new URL("accessible-input-matrix.csv", artifactDir), "utf8");
    const records = parseCsv(csv);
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
    for (const row of rows.filter((row) => row[0] !== "cross-language")) {
      expect(row[3]?.split(";")).toEqual(["CT-1", "CT-2", "CT-3", "CT-4"]);
    }
  });

  test("artifacts end with exactly one final newline", () => {
    for (const name of ["access-protocol.md", "timing-sheet.csv", "accessible-input-matrix.csv"]) {
      const text = readFileSync(new URL(name, artifactDir), "utf8");
      expect(text.endsWith("\n")).toBe(true);
      expect(text.endsWith("\n\n")).toBe(false);
    }
    const protocolText = readFileSync(new URL("protocol.json", artifactDir), "utf8");
    expect(protocolText.endsWith("\n")).toBe(true);
    expect(protocolText.endsWith("\n\n")).toBe(false);
  });

  test("bilingual script has en and de sections, both prompts and preserved literals", () => {
    const markdown = readFileSync(new URL("access-protocol.md", artifactDir), "utf8");
    expect(markdown).toContain("## Bilingual participant script");
    expect(markdown).toContain("### English (en)");
    expect(markdown).toContain("### Deutsch (de)");
    expect(markdown).toContain("## Timing sheet");
    expect(markdown).toContain("## Accessible input matrix");
    expect(markdown).toContain("## Predeclared failure rubric");
    expect(markdown).toContain(STUDY_PROTOCOL.scenario.handbook.literalQuote);
    const atlasGrant = STUDY_PROTOCOL.scenario.projects[0]?.approvedGrant;
    expect(atlasGrant?.literalQuote).toBeDefined();
    expect(markdown).toContain(atlasGrant!.literalQuote);
    for (const task of STUDY_PROTOCOL.design.tasks) {
      expect(markdown).toContain(task.prompt.en);
      expect(markdown).toContain(task.prompt.de);
      expect(task.prompt.en).not.toBe(task.prompt.de);
    }
    expect(markdown).toContain("`outcomes: []`");
    expect(markdown).toContain("cited_recall_clean_start_confirmed");
    expect(markdown).toContain("correction_clean_start_confirmed");
  });
});

function camel(column: string): string {
  return column.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase());
}

describe("predeclared failure rubric controls", () => {
  test("positive control: 18 of 20 complete both within limits and all manual modes pass", () => {
    const protocol = passedMatrixProtocol();
    const rows = timingRowsWithFailures(protocol);
    const timing = evaluateTimingSheet(rows, protocol);
    expect(timing.status).toBe("pass");
    expect(timing.completedBothWithinLimits).toBe(18);
    expect(timing.required).toBe(18);
    expect(timing.unfinished).toHaveLength(2);
    expect(timing.issues).toEqual([]);
    const qualification = evaluateAccessQualification(protocol, rows);
    expect(qualification.claim).toBe("pass");
    expect(qualification.matrix).toEqual({ pass: 8, fail: 0, unmeasured: 0 });
  });

  test("positive boundary: exactly 300 s and 600 s pass", () => {
    const protocol = passedMatrixProtocol();
    const rows = createTimingSheetRows(protocol).map((_, index) =>
      filledRow(protocol, index, {}, 300, 600),
    );
    const timing = evaluateTimingSheet(rows, protocol);
    expect(timing.status).toBe("pass");
    expect(timing.completedBothWithinLimits).toBe(20);
  });

  test("negative control: 17 of 20 completes fails the access gate", () => {
    const protocol = passedMatrixProtocol();
    const rows = timingRowsWithFailures(protocol);
    rows[17] = filledRow(
      protocol,
      17,
      { bothWithinLimits: "false", unfinishedTasks: "Task 1 exceeded five minutes" },
      301,
      510,
    );
    const timing = evaluateTimingSheet(rows, protocol);
    expect(timing.status).toBe("fail");
    expect(timing.completedBothWithinLimits).toBe(17);
    expect(evaluateAccessQualification(protocol, rows).claim).toBe("fail");
  });

  test("negative control: 301 s cited recall or 601 s correction does not complete", () => {
    const protocol = passedMatrixProtocol();
    const rows = timingRowsWithFailures(protocol);
    rows[0] = filledRow(
      protocol,
      0,
      { bothWithinLimits: "false", unfinishedTasks: "Task 1 over limit" },
      301,
      510,
    );
    rows[1] = filledRow(
      protocol,
      1,
      { bothWithinLimits: "false", unfinishedTasks: "Task 2 over limit" },
      240,
      601,
    );
    const timing = evaluateTimingSheet(rows, protocol);
    expect(timing.completedBothWithinLimits).toBe(16);
    expect(timing.status).toBe("fail");
  });

  test("negative control: non-clean-start or protocol deviation does not complete", () => {
    const protocol = passedMatrixProtocol();
    const rows = timingRowsWithFailures(protocol);
    rows[0] = filledRow(protocol, 0, {
      correctionCleanStartConfirmed: "false",
      bothWithinLimits: "false",
      unfinishedTasks: "Task 2 not from a clean start",
    });
    rows[1] = filledRow(protocol, 1, {
      protocolDeviation: "moderator revealed answer",
      bothWithinLimits: "false",
      unfinishedTasks: "Protocol deviation",
    });
    const timing = evaluateTimingSheet(rows, protocol);
    expect(timing.completedBothWithinLimits).toBe(16);
    expect(timing.status).toBe("fail");
  });

  test("negative control: blank outcomes are unmeasured, never pass", () => {
    const protocol = passedMatrixProtocol();
    const rows = createTimingSheetRows(protocol);
    const timing = evaluateTimingSheet(rows, protocol);
    expect(timing.status).toBe("unmeasured");
    expect(timing.completedBothWithinLimits).toBe(0);
    expect(timing.issues.some((issue) => issue.startsWith("blank_row:P01"))).toBe(true);
    expect(evaluateAccessQualification(protocol, rows).claim).toBe("unmeasured");
  });

  test("negative control: one blank or undocumented failed row makes the sheet unmeasured", () => {
    const protocol = passedMatrixProtocol();
    const rows = timingRowsWithFailures(protocol);
    rows[0] = createTimingSheetRows(protocol)[0]!;
    expect(evaluateTimingSheet(rows, protocol).status).toBe("unmeasured");

    const rows2 = timingRowsWithFailures(protocol);
    rows2[18] = filledRow(
      protocol,
      18,
      { bothWithinLimits: "false", unfinishedTasks: "" },
      301,
      510,
    );
    const timing = evaluateTimingSheet(rows2, protocol);
    expect(timing.status).toBe("unmeasured");
    expect(timing.issues).toContain("undocumented_unfinished:P19");
  });

  test("negative control: mismatched timestamps or both_within_limits flag are unmeasured", () => {
    const protocol = passedMatrixProtocol();
    const rows = timingRowsWithFailures(protocol);
    rows[0] = filledRow(protocol, 0, {
      citedRecallEndUtc: isoAt(999),
      bothWithinLimits: "true",
    });
    const timing = evaluateTimingSheet(rows, protocol);
    expect(timing.status).toBe("unmeasured");
    expect(timing.issues).toContain("invalid_timing:P01:cited_recall");

    const rows2 = timingRowsWithFailures(protocol);
    rows2[0] = filledRow(protocol, 0, { bothWithinLimits: "false" });
    expect(evaluateTimingSheet(rows2, protocol).status).toBe("unmeasured");
  });

  test("negative controls: failed or missing manual review mode and automated-only", () => {
    const rows = timingRowsWithFailures(passedMatrixProtocol());

    const voiceoverFail = passedMatrixProtocol();
    voiceoverFail.inputMatrix = voiceoverFail.inputMatrix.map((row) =>
      row.id === "voiceover" ? { ...row, status: "fail" } : row,
    );
    expect(evaluateAccessQualification(voiceoverFail, rows).claim).toBe("fail");

    const reducedMotionBlank = passedMatrixProtocol();
    reducedMotionBlank.inputMatrix = reducedMotionBlank.inputMatrix.map((row) =>
      row.id === "reduced-motion" ? { ...row, status: "" } : row,
    );
    const qualification = evaluateAccessQualification(reducedMotionBlank, rows);
    expect(qualification.claim).toBe("unmeasured");
    expect(qualification.matrix.unmeasured).toBe(1);

    const germanUnmeasured = passedMatrixProtocol();
    germanUnmeasured.inputMatrix = germanUnmeasured.inputMatrix.map((row) =>
      row.id === "locale-de" ? { ...row, status: "unmeasured" } : row,
    );
    expect(evaluateAccessQualification(germanUnmeasured, rows).claim).toBe("unmeasured");
  });

  test("discriminating protocol mutations each produce their own finding", () => {
    const cases: Array<[string, (protocol: StudyProtocol) => void]> = [
      ["outcomes_not_empty", (p) => p.outcomes.push({ participantId: "P01" })],
      ["recruitment_started", (p) => { p.recruitmentStarted = true; }],
      ["live_trials_conducted", (p) => { p.liveTrialsConducted = true; }],
      ["timing_outcomes_not_empty", (p) => { p.timingSheet.outcomesEmpty = false; }],
      ["missing_locale_script_de", (p) => { delete (p.participantScript as Partial<Record<string, unknown>>).de; }],
      ["script_incomplete_de_setup", (p) => { p.participantScript.de.setup = " "; }],
      ["script_parity", (p) => { delete (p.participantScript.en as Partial<typeof p.participantScript.en>).consent; }],
      ["task_limit_t2", (p) => { p.design.tasks[1]!.limitSeconds = 900; }],
      ["task_localization_study-t1-cited-recall_prompt", (p) => { p.design.tasks[0]!.prompt.de = ""; }],
      ["task_prompt_not_translated_study-t1-cited-recall", (p) => { p.design.tasks[0]!.prompt.de = p.design.tasks[0]!.prompt.en; }],
      ["participant_count", (p) => { p.design.participants = 19; }],
      ["clean_start_disabled", (p) => { p.design.cleanStart = false; }],
      ["not_new_participants_only", (p) => { p.design.newParticipantsOnly = false; }],
      ["locales_mismatch", (p) => { p.design.locales = ["en"]; }],
      ["locale_assignment", (p) => { p.design.localeAssignment.en = 11; }],
      ["threshold_participants_completed", (p) => { p.thresholds.participantsCompleted = 17; }],
      ["threshold_t1_limit", (p) => { p.thresholds.citedRecallLimitSeconds = 600; }],
      ["threshold_t2_limit", (p) => { p.thresholds.correctionLimitSeconds = 900; }],
      ["wcag_mismatch", (p) => { p.thresholds.wcag = "WCAG 2.1 AA"; }],
      ["automated_only_claim", (p) => { p.thresholds.automatedChecksAloneSuffice = true; }],
      ["timeouts_not_counted", (p) => { p.thresholds.countTimeoutsAndAbandoned = false; }],
      ["review_modes_mismatch", (p) => { p.thresholds.requiredReviewModes = ["keyboard", "nvda"]; }],
      ["scenario_not_scripted", (p) => { p.scenario.scriptedDataOnly = false; }],
      ["literals_not_preserved", (p) => { p.scenario.preserveLiterals = false; }],
      ["matrix_missing_row_voiceover", (p) => { p.inputMatrix = p.inputMatrix.filter((row) => row.id !== "voiceover"); }],
      ["matrix_missing_row_cross-language", (p) => { p.inputMatrix = p.inputMatrix.filter((row) => row.id !== "cross-language"); }],
      ["matrix_status_not_empty_keyboard", (p) => { p.inputMatrix[0]!.status = "pass"; }],
      ["matrix_mode_coverage_nvda", (p) => { p.inputMatrix.find((row) => row.id === "nvda")!.criticalTasks = ["CT-1"]; }],
      ["matrix_no_tasks_locale-de", (p) => { p.inputMatrix.find((row) => row.id === "locale-de")!.criticalTasks = []; }],
      ["rubric_not_predeclared", (p) => { p.failureRubric.predeclared = false; }],
      ["rubric_not_binary_T1-time", (p) => { p.failureRubric.perParticipant.find((c) => c.id === "T1-time")!.binary = false; }],
      ["gate_missing_access-nvda", (p) => { p.failureRubric.gates = p.failureRubric.gates.filter((g) => g.id !== "access-nvda"); }],
      ["gate_completion_threshold", (p) => { p.failureRubric.gates.find((g) => g.id === "access-completion")!.threshold.required = 17; }],
      ["gate_sample_threshold", (p) => { p.failureRubric.gates.find((g) => g.id === "access-sample")!.threshold.exclusionsAllowed = true; }],
      ["gate_wcag_threshold", (p) => { p.failureRubric.gates.find((g) => g.id === "access-wcag")!.threshold.automatedChecksAloneSuffice = true; }],
      ["gate_unfinished_threshold", (p) => { p.failureRubric.gates.find((g) => g.id === "access-unfinished")!.threshold.missingEvidence = "pass"; }],
      ["gate_cross_language_threshold", (p) => { p.failureRubric.gates.find((g) => g.id === "access-cross-language")!.threshold.separate = false; }],
      ["gate_mode_threshold_voiceover", (p) => { p.failureRubric.gates.find((g) => g.id === "access-voiceover")!.threshold.modes = ["keyboard"]; }],
      ["schema_mismatch", (p) => { p.schema = "cortex/access-study@0"; }],
      ["status_not_predeclared", (p) => { p.status = "complete"; }],
    ];
    for (const [expectedCode, mutate] of cases) {
      expect({ expectedCode, codes: codesFor(mutate).includes(expectedCode) }).toEqual({
        expectedCode,
        codes: true,
      });
    }
  });

  test("filled protocol passes structural validation but invalid filled protocol fails qualification", () => {
    const filled = passedMatrixProtocol();
    expect(validateProtocol(filled, { allowFilled: true })).toEqual([]);
    const rows = timingRowsWithFailures(filled);
    const bad = cloneProtocol();
    bad.inputMatrix = filled.inputMatrix.map((row) => ({ ...row }));
    bad.thresholds.participantsCompleted = 17;
    const qualification = evaluateAccessQualification(bad, rows);
    expect(qualification.claim).toBe("fail");
    expect(qualification.findings.map((finding) => finding.code)).toContain(
      "threshold_participants_completed",
    );
  });

  test("normalizeRow helper keeps test doubles pure and no live files are touched", () => {
    const protocol = passedMatrixProtocol();
    const expected = createTimingSheetRows(protocol)[0]!;
    const normalized = normalizeRow(filledRow(protocol, 0), expected);
    expect(normalized.participantId).toBe("P01");
    expect(normalized.locale).toBe("en");
  });
});
