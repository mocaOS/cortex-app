import protocolData from "./protocol.json";

export type Locale = "en" | "de";
export type ClaimStatus = "pass" | "fail" | "unmeasured";

export interface LocalizedText {
  en: string;
  de: string;
}

export interface StudyTask {
  id: string;
  family: string;
  kind: string;
  limitSeconds: number;
  limitText: LocalizedText;
  prompt: LocalizedText;
  passCriteria: LocalizedText;
}

export interface CriticalTask {
  id: string;
  name: LocalizedText;
  steps: Record<Locale, string[]>;
}

export interface ParticipantScriptLocale {
  setup: string;
  consent: string;
  introduction: string;
  resetBeforeTask2: string;
  neutralClarifications: string[];
  moderatorRules: string[];
  debrief: string;
}

export interface InputMatrixRow {
  id: string;
  mode: string;
  wcag: string[];
  criticalTasks: string[];
  expectation: string;
  evidence: string;
  status: string;
}

export interface Gate {
  id: string;
  criterion: string;
  threshold: Record<string, unknown>;
}

export interface FailureRubric {
  predeclared: boolean;
  perParticipant: Array<{ id: string; taskId: string; binary: boolean; criterion: string }>;
  gates: Gate[];
  claimStatuses: string[];
  failureDispositions: Array<{ id: string; finding: string; disposition: string }>;
}

export interface StudyProtocol {
  schema: string;
  studyId: string;
  status: string;
  recruitmentStarted: boolean;
  liveTrialsConducted: boolean;
  scenario: {
    id: string;
    family: string;
    scriptedDataOnly: boolean;
    localeKeys: string[];
    preserveLiterals: boolean;
    handbook: { revision: string; rule: { value: string; unit: string }; literalQuote: string };
    projects: Array<{
      id: string;
      name: LocalizedText;
      requestHours: string;
      approvedGrant: null | {
        value: string;
        unit: string;
        approver: string;
        authority: string;
        validThrough: string;
        literalQuote: string;
      };
    }>;
    correction: {
      projectId: string;
      kind: string;
      from: { value: string; unit: string };
      to: { value: string; unit: string };
      effective: LocalizedText;
      approvedBy: string;
      expectedAfter: Record<string, { value: string; unit: string }>;
    };
    unavailableRegisterProbe: string;
  };
  design: {
    participants: number;
    newParticipantsOnly: boolean;
    cleanStart: boolean;
    locales: string[];
    localeAssignment: Record<string, number>;
    tasks: StudyTask[];
  };
  thresholds: {
    participantsRequired: number;
    participantsCompleted: number;
    citedRecallLimitSeconds: number;
    correctionLimitSeconds: number;
    wcag: string;
    requiredReviewModes: string[];
    crossLanguageSeparate: boolean;
    automatedChecksAloneSuffice: boolean;
    countTimeoutsAndAbandoned: boolean;
  };
  criticalTasks: CriticalTask[];
  participantScript: Record<Locale, ParticipantScriptLocale>;
  timingSheet: { outcomesEmpty: boolean; columns: string[] };
  inputMatrix: InputMatrixRow[];
  failureRubric: FailureRubric;
  outcomes: unknown[];
}

export interface TimingRow {
  participantId: string;
  locale: string;
  citedRecallCleanStartConfirmed: string;
  citedRecallStartUtc: string;
  citedRecallEndUtc: string;
  citedRecallSeconds: string;
  citedRecallCompleted: string;
  citedRecallCitationVerified: string;
  correctionCleanStartConfirmed: string;
  correctionStartUtc: string;
  correctionEndUtc: string;
  correctionSeconds: string;
  correctionCompleted: string;
  correctionPreviewCancelVerified: string;
  correctionEffectVerified: string;
  bothWithinLimits: string;
  moderatorNudges: string;
  protocolDeviation: string;
  unfinishedTasks: string;
  notes: string;
}

export interface ValidationFinding {
  code: string;
  path: string;
  message: string;
}

export interface TimingEvaluation {
  status: ClaimStatus;
  participants: number;
  completedBothWithinLimits: number;
  required: number;
  unfinished: Array<{ participantId: string; reason: string }>;
  issues: string[];
}

export interface AccessQualification {
  claim: ClaimStatus;
  timing: TimingEvaluation;
  matrix: { pass: number; fail: number; unmeasured: number };
  findings: ValidationFinding[];
}

export const STUDY_PROTOCOL = protocolData as unknown as StudyProtocol;

export const LOCALES: readonly Locale[] = ["en", "de"];

export const TIMING_COLUMNS = [
  "participant_id",
  "locale",
  "cited_recall_clean_start_confirmed",
  "cited_recall_start_utc",
  "cited_recall_end_utc",
  "cited_recall_seconds",
  "cited_recall_completed",
  "cited_recall_citation_verified",
  "correction_clean_start_confirmed",
  "correction_start_utc",
  "correction_end_utc",
  "correction_seconds",
  "correction_completed",
  "correction_preview_cancel_verified",
  "correction_effect_verified",
  "both_within_limits",
  "moderator_nudges",
  "protocol_deviation",
  "unfinished_tasks",
  "notes",
] as const;

type TimingColumn = (typeof TIMING_COLUMNS)[number];

const TIMING_KEYS: Record<TimingColumn, keyof TimingRow> = {
  participant_id: "participantId",
  locale: "locale",
  cited_recall_clean_start_confirmed: "citedRecallCleanStartConfirmed",
  cited_recall_start_utc: "citedRecallStartUtc",
  cited_recall_end_utc: "citedRecallEndUtc",
  cited_recall_seconds: "citedRecallSeconds",
  cited_recall_completed: "citedRecallCompleted",
  cited_recall_citation_verified: "citedRecallCitationVerified",
  correction_clean_start_confirmed: "correctionCleanStartConfirmed",
  correction_start_utc: "correctionStartUtc",
  correction_end_utc: "correctionEndUtc",
  correction_seconds: "correctionSeconds",
  correction_completed: "correctionCompleted",
  correction_preview_cancel_verified: "correctionPreviewCancelVerified",
  correction_effect_verified: "correctionEffectVerified",
  both_within_limits: "bothWithinLimits",
  moderator_nudges: "moderatorNudges",
  protocol_deviation: "protocolDeviation",
  unfinished_tasks: "unfinishedTasks",
  notes: "notes",
};

const REQUIRED_MATRIX_IDS = [
  "keyboard",
  "nvda",
  "voiceover",
  "zoom-200",
  "reduced-motion",
  "locale-en",
  "locale-de",
  "cross-language",
] as const;

const REQUIRED_REVIEW_MODES = [
  "keyboard",
  "nvda",
  "voiceover",
  "zoom-200",
  "reduced-motion",
  "locale-en",
  "locale-de",
] as const;

const REQUIRED_CRITICAL_TASKS = ["CT-1", "CT-2", "CT-3", "CT-4"] as const;

const REQUIRED_SCRIPT_FIELDS: Array<keyof ParticipantScriptLocale> = [
  "setup",
  "consent",
  "introduction",
  "resetBeforeTask2",
  "neutralClarifications",
  "moderatorRules",
  "debrief",
];

const REQUIRED_TASKS = ["study-t1-cited-recall", "study-t2-correction"] as const;

function blankOutcomeFields(row: TimingRow): string[] {
  const keys = Object.keys(TIMING_KEYS).filter(
    (key) => key !== "participant_id" && key !== "locale",
  ) as TimingColumn[];
  return keys.map((key) => row[TIMING_KEYS[key]]);
}

export function createTimingSheetRows(protocol: StudyProtocol = STUDY_PROTOCOL): TimingRow[] {
  const rows: TimingRow[] = [];
  for (let index = 0; index < protocol.design.participants; index += 1) {
    const locale: Locale = index % 2 === 0 ? "en" : "de";
    rows.push({
      participantId: `P${String(index + 1).padStart(2, "0")}`,
      locale,
      citedRecallCleanStartConfirmed: "",
      citedRecallStartUtc: "",
      citedRecallEndUtc: "",
      citedRecallSeconds: "",
      citedRecallCompleted: "",
      citedRecallCitationVerified: "",
      correctionCleanStartConfirmed: "",
      correctionStartUtc: "",
      correctionEndUtc: "",
      correctionSeconds: "",
      correctionCompleted: "",
      correctionPreviewCancelVerified: "",
      correctionEffectVerified: "",
      bothWithinLimits: "",
      moderatorNudges: "",
      protocolDeviation: "",
      unfinishedTasks: "",
      notes: "",
    });
  }
  return rows;
}

function csvField(value: string): string {
  return /[",\n\r]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

export function renderTimingSheetCsv(protocol: StudyProtocol = STUDY_PROTOCOL): string {
  const header = [...TIMING_COLUMNS].join(",");
  const rows = createTimingSheetRows(protocol).map((row) =>
    TIMING_COLUMNS.map((column) => csvField(row[TIMING_KEYS[column]])).join(","),
  );
  return `${[header, ...rows].join("\n")}\n`;
}

export function renderInputMatrixCsv(protocol: StudyProtocol = STUDY_PROTOCOL): string {
  const header = "check_id,mode,wcag,critical_tasks,expectation,evidence,status";
  const rows = protocol.inputMatrix.map((row) =>
    [
      csvField(row.id),
      csvField(row.mode),
      csvField(row.wcag.join(";")),
      csvField(row.criticalTasks.join(";")),
      csvField(row.expectation),
      csvField(row.evidence),
      csvField(row.status),
    ].join(","),
  );
  return `${[header, ...rows].join("\n")}\n`;
}

export function parseCsv(input: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index]!;
    if (quoted) {
      if (char === '"' && input[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ",") {
      record.push(field);
      field = "";
    } else if (char === "\n") {
      record.push(field);
      field = "";
      records.push(record);
      record = [];
    } else if (char === "\r") {
      // Ignore CR in CRLF line endings.
    } else {
      field += char;
    }
  }
  if (field.length > 0 || record.length > 0) {
    record.push(field);
    records.push(record);
  }
  return records;
}

export function parseTimingSheetCsv(csv: string): TimingRow[] {
  const records = parseCsv(csv);
  const header = records[0];
  if (!header || header.join(",") !== [...TIMING_COLUMNS].join(",")) {
    throw new Error("timing sheet header does not match protocol columns");
  }
  return records.slice(1).filter((record) => record.length > 1).map((record) => {
    const row = {} as Record<keyof TimingRow, string>;
    TIMING_COLUMNS.forEach((column, index) => {
      row[TIMING_KEYS[column]] = record[index] ?? "";
    });
    return row as unknown as TimingRow;
  });
}

function escapeMarkdown(value: string): string {
  return value.replaceAll("|", "\\|").replaceAll("\n", " ");
}

function localizedTask(protocol: StudyProtocol, id: string): StudyTask {
  const task = protocol.design.tasks.find((candidate) => candidate.id === id);
  if (!task) throw new Error(`missing task ${id}`);
  return task;
}

export function renderAccessProtocolMarkdown(protocol: StudyProtocol = STUDY_PROTOCOL): string {
  const lines: string[] = [];
  const task1 = localizedTask(protocol, "study-t1-cited-recall");
  const task2 = localizedTask(protocol, "study-t2-correction");
  const linesPush = (...items: string[]): void => {
    lines.push(...items);
  };

  linesPush(
    "# Cortex access study protocol — Wave 55 §8",
    "",
    `- Schema: \`${protocol.schema}\``,
    `- Study: \`${protocol.studyId}\``,
    `- Status: \`${protocol.status}\` (predeclared before recruitment or trials)`,
    `- Recruitment started: \`${protocol.recruitmentStarted}\``,
    `- Live trials conducted: \`${protocol.liveTrialsConducted}\``,
    `- Participant outcomes: empty (\`outcomes: []\`); all timing-sheet outcome cells are blank`,
    `- Scenario: \`${protocol.scenario.id}\` · family \`${protocol.scenario.family}\` · scripted data only`,
    "",
    "## Boundaries",
    "",
    "- No recruitment and no live trials have occurred. Participant outcomes stay empty until a separately authorized study is run.",
    "- Scripted data only: three fictional projects, one handbook revision, one approved grant, one correction. Literal quotes and units are preserved.",
    "- Automated checks alone confer no WCAG 2.2 AA conformance claim; manual assistive-technology review is required.",
    "- Missing evidence yields `unmeasured`, never `pass`. Timeouts, withdrawals and unfinished tasks stay in the denominator of 20.",
    "",
    "## Scripted scenario and task IDs",
    "",
    `Handbook \`${protocol.scenario.handbook.revision}\`: ${protocol.scenario.handbook.rule.value} ${protocol.scenario.handbook.rule.unit} default — “${protocol.scenario.handbook.literalQuote}”`,
    "",
    "| Project | Request | Approved grant | Correction | Expected after |",
    "| --- | --- | --- | --- | --- |",
  );
  for (const project of protocol.scenario.projects) {
    const expected = protocol.scenario.correction.expectedAfter[project.id];
    const grant = project.approvedGrant
      ? `${project.approvedGrant.value} ${project.approvedGrant.unit} by ${project.approvedGrant.approver} through ${project.approvedGrant.validThrough} — “${project.approvedGrant.literalQuote}”`
      : "none (default)";
    linesPush(
      `| ${escapeMarkdown(project.name.en)} / ${escapeMarkdown(project.name.de)} (\`${project.id}\`) | ${project.requestHours} h | ${grant} | ${project.id === protocol.scenario.correction.projectId ? `${protocol.scenario.correction.from.value} → ${protocol.scenario.correction.to.value} ${protocol.scenario.correction.to.unit} (${protocol.scenario.correction.kind}, ${protocol.scenario.correction.effective.en})` : "—"} | ${expected ? `${expected.value} ${expected.unit}` : "—"} |`,
    );
  }
  linesPush(
    "",
    "| Task ID | Family | Kind | Limit | Prompt (en) |",
    "| --- | --- | --- | --- | --- |",
    `| \`${task1.id}\` | ${task1.family} | ${task1.kind} | ${task1.limitSeconds} s | ${escapeMarkdown(task1.prompt.en)} |`,
    `| \`${task2.id}\` | ${task2.family} | ${task2.kind} | ${task2.limitSeconds} s | ${escapeMarkdown(task2.prompt.en)} |`,
    "",
    "## Bilingual participant script",
    "",
    "The moderator reads the section matching the assigned interface locale. Task prompts come from the scripted task IDs; literal quotes and units are never translated or reworded in citations.",
    "",
  );

  for (const locale of LOCALES) {
    const script = protocol.participantScript[locale];
    if (!script) continue;
    const labels =
      locale === "en"
        ? {
            title: "English (en)",
            task1: "Task 1",
            task2: "Task 2",
            setup: "Setup",
            consent: "Consent",
            introduction: "Introduction",
            reset: "Reset before Task 2",
            prompt: "Prompt",
            passCheck: "Moderator-only pass check",
            clarifications: "Neutral clarifications (max one repeat; record in `moderator_nudges`)",
            rules: "Moderator rules",
            debrief: "Debrief",
          }
        : {
            title: "Deutsch (de)",
            task1: "Aufgabe 1",
            task2: "Aufgabe 2",
            setup: "Setup",
            consent: "Einwilligung",
            introduction: "Einleitung",
            reset: "Zurücksetzen vor Aufgabe 2",
            prompt: "Aufgabenstellung",
            passCheck: "Nur für Moderation – Bestandenprüfung",
            clarifications: "Neutrale Klärungen (höchstens einmal wiederholen; in `moderator_nudges` erfassen)",
            rules: "Moderationsregeln",
            debrief: "Abschluss",
          };
    linesPush(
      `### ${labels.title}`,
      "",
      `**${labels.setup}.** ${script.setup}`,
      "",
      `**${labels.consent}.** ${script.consent}`,
      "",
      `**${labels.introduction}.** ${script.introduction}`,
      "",
      `**${labels.task1} — \`${task1.id}\` — ${task1.limitText[locale]}**`,
      "",
      `${labels.prompt}: ${task1.prompt[locale]}`,
      "",
      `${labels.passCheck}: ${task1.passCriteria[locale]}`,
      "",
      `**${labels.reset}.** ${script.resetBeforeTask2}`,
      "",
      `**${labels.task2} — \`${task2.id}\` — ${task2.limitText[locale]}**`,
      "",
      `${labels.prompt}: ${task2.prompt[locale]}`,
      "",
      `${labels.passCheck}: ${task2.passCriteria[locale]}`,
      "",
      `**${labels.clarifications}.**`,
      "",
      ...script.neutralClarifications.map((line) => `- ${line}`),
      "",
      `**${labels.rules}.**`,
      "",
      ...script.moderatorRules.map((line) => `- ${line}`),
      "",
      `**${labels.debrief}.** ${script.debrief}`,
      "",
    );
  }

  linesPush(
    "## Timing sheet",
    "",
    "Both timings start from a clean start: a new home directory, a new database seeded from the scripted scenario, and a fresh browser profile. Task 2 resets to the same clean pre-correction state; there is no carryover. Each timer runs from prompt display until completion or the limit.",
    "",
    `- Citation requirement: cited recall completes within **${protocol.thresholds.citedRecallLimitSeconds} s (five minutes)**.`,
    `- Correction requirement: correction completes within **${protocol.thresholds.correctionLimitSeconds} s (ten minutes)**.`,
    `- Access completion gate: **at least ${protocol.thresholds.participantsCompleted} of ${protocol.thresholds.participantsRequired}** new participants complete both tasks within their limits.`,
    `- Assignment: ${protocol.design.localeAssignment.en} en, ${protocol.design.localeAssignment.de} de; participants \`P01\`–\`P${String(protocol.design.participants).padStart(2, "0")}\`.`,
    "- Record start and end UTC timestamps and elapsed seconds; timestamps must agree with elapsed seconds within one second.",
    "- Every outcome cell is blank in `timing-sheet.csv`; timeouts, withdrawals and deviations stay in the denominator and are documented in `unfinished_tasks`.",
    "",
    `Columns: ${protocol.timingSheet.columns.map((column) => `\`${column}\``).join(", ")}.`,
    "",
    "## Accessible input matrix",
    "",
    "Critical tasks:",
    "",
    "| ID | Critical task | Steps (en) |",
    "| --- | --- | --- |",
  );
  for (const task of protocol.criticalTasks) {
    linesPush(
      `| ${task.id} | ${escapeMarkdown(task.name.en)} | ${escapeMarkdown((task.steps.en ?? []).join("; "))} |`,
    );
  }
  linesPush(
    "",
    "| Check | Input / condition | WCAG 2.2 AA refs | Critical tasks | Expectation | Evidence required | Status |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  );
  for (const row of protocol.inputMatrix) {
    linesPush(
      `| \`${row.id}\` | ${escapeMarkdown(row.mode)} | ${row.wcag.join(", ")} | ${row.criticalTasks.join(", ")} | ${escapeMarkdown(row.expectation)} | ${escapeMarkdown(row.evidence)} | ${row.status === "" ? "(empty)" : row.status} |`,
    );
  }
  linesPush(
    "",
    "All required review modes cover every critical task: keyboard, NVDA, VoiceOver, 200% zoom, reduced motion, English locale and German locale. Cross-language questions are exercised separately. All matrix status cells are blank in `accessible-input-matrix.csv`.",
    "",
    "## Predeclared failure rubric",
    "",
    `Predeclared: \`${protocol.failureRubric.predeclared}\`. Claim statuses: ${protocol.failureRubric.claimStatuses.map((status) => `\`${status}\``).join(", ")}.`,
    "",
    "### Per-participant binary criteria",
    "",
    "| Criterion | Task | Binary | Condition |",
    "| --- | --- | --- | --- |",
  );
  for (const criterion of protocol.failureRubric.perParticipant) {
    linesPush(
      `| \`${criterion.id}\` | \`${criterion.taskId}\` | ${criterion.binary} | ${escapeMarkdown(criterion.criterion)} |`,
    );
  }
  linesPush(
    "",
    "A participant completes both tasks only when every criterion for both tasks is true, `cited_recall_clean_start_confirmed` and `correction_clean_start_confirmed` are true, and `protocol_deviation` is empty. Otherwise the participant is unfinished and remains in the denominator.",
    "",
    "### Qualification gates",
    "",
    "| Gate | Criterion | Threshold |",
    "| --- | --- | --- |",
  );
  for (const gate of protocol.failureRubric.gates) {
    linesPush(
      `| \`${gate.id}\` | ${escapeMarkdown(gate.criterion)} | \`${escapeMarkdown(JSON.stringify(gate.threshold))}\` |`,
    );
  }
  linesPush(
    "",
    "### Failure dispositions",
    "",
    "| Finding | Disposition |",
    "| --- | --- |",
  );
  for (const item of protocol.failureRubric.failureDispositions) {
    linesPush(`| ${escapeMarkdown(item.finding)} | ${escapeMarkdown(item.disposition)} |`);
  }
  linesPush(
    "",
    "## Empty participant outcomes",
    "",
    `- \`outcomes\`: \`${JSON.stringify(protocol.outcomes)}\``,
    "- Timing sheet rows: empty outcome columns in `timing-sheet.csv`.",
    "- Accessible matrix statuses: empty in `accessible-input-matrix.csv`.",
    "- Any study result without filled timings and manual review evidence is `unmeasured`, not a pass.",
  );
  return `${lines.join("\n")}\n`;
}

export function validateProtocol(
  protocol: StudyProtocol = STUDY_PROTOCOL,
  options: { allowFilled?: boolean } = {},
): ValidationFinding[] {
  const findings: ValidationFinding[] = [];
  const add = (code: string, path: string, message: string): void => {
    findings.push({ code, path, message });
  };
  const allowFilled = options.allowFilled === true;

  if (protocol.schema !== "cortex/access-study@1") add("schema_mismatch", "schema", "expected cortex/access-study@1");
  if (protocol.status !== "predeclared") add("status_not_predeclared", "status", "status must be predeclared");
  if (protocol.recruitmentStarted !== false) add("recruitment_started", "recruitmentStarted", "no recruitment yet");
  if (protocol.liveTrialsConducted !== false) add("live_trials_conducted", "liveTrialsConducted", "no live trials yet");
  if (!allowFilled) {
    if (protocol.outcomes.length !== 0) add("outcomes_not_empty", "outcomes", "participant outcomes must stay empty");
    if (protocol.timingSheet.outcomesEmpty !== true) add("timing_outcomes_not_empty", "timingSheet.outcomesEmpty", "timing outcomes must stay empty");
  }

  if (protocol.design.participants !== 20) add("participant_count", "design.participants", "expected 20 participants");
  if (protocol.design.newParticipantsOnly !== true) add("not_new_participants_only", "design.newParticipantsOnly", "new participants only");
  if (protocol.design.cleanStart !== true) add("clean_start_disabled", "design.cleanStart", "clean start required");
  if (protocol.design.locales.join(",") !== "en,de") add("locales_mismatch", "design.locales", "expected en and de");
  if (
    protocol.design.localeAssignment.en !== 10 ||
    protocol.design.localeAssignment.de !== 10
  ) {
    add("locale_assignment", "design.localeAssignment", "expected 10 en and 10 de");
  }

  for (const taskId of REQUIRED_TASKS) {
    if (!protocol.design.tasks.some((task) => task.id === taskId)) {
      add(`task_missing_${taskId}`, "design.tasks", `missing task ${taskId}`);
    }
  }
  const task1 = protocol.design.tasks.find((task) => task.id === "study-t1-cited-recall");
  const task2 = protocol.design.tasks.find((task) => task.id === "study-t2-correction");
  if (task1 && task1.limitSeconds !== 300) add("task_limit_t1", "design.tasks", "cited recall limit must be 300 seconds");
  if (task2 && task2.limitSeconds !== 600) add("task_limit_t2", "design.tasks", "correction limit must be 600 seconds");
  for (const task of protocol.design.tasks) {
    for (const field of ["prompt", "passCriteria", "limitText"] as const) {
      if (!task[field]?.en?.trim() || !task[field]?.de?.trim()) {
        add(`task_localization_${task.id}_${field}`, "design.tasks", `${task.id}.${field} needs en and de`);
      }
    }
    if (task.prompt?.en === task.prompt?.de) {
      add(`task_prompt_not_translated_${task.id}`, "design.tasks", `${task.id} prompt en and de must differ`);
    }
  }

  for (const locale of LOCALES) {
    const script = protocol.participantScript[locale];
    if (!script) {
      add(`missing_locale_script_${locale}`, `participantScript.${locale}`, `missing ${locale} script`);
      continue;
    }
    for (const field of REQUIRED_SCRIPT_FIELDS) {
      const value = script[field];
      const empty = Array.isArray(value)
        ? value.length === 0 || value.some((line) => !line.trim())
        : !value || !value.trim();
      if (empty) {
        add(`script_incomplete_${locale}_${field}`, `participantScript.${locale}.${field}`, "script field missing or empty");
      }
    }
  }
  const enKeys = Object.keys(protocol.participantScript.en ?? {}).sort().join(",");
  const deKeys = Object.keys(protocol.participantScript.de ?? {}).sort().join(",");
  if (enKeys !== deKeys) add("script_parity", "participantScript", "en and de script fields must match");

  if (protocol.timingSheet.columns.join(",") !== TIMING_COLUMNS.join(",")) {
    add("timing_columns_mismatch", "timingSheet.columns", "timing columns must match protocol");
  }
  const emptyRows = createTimingSheetRows(protocol);
  if (emptyRows.length !== 20) add("timing_row_count", "timingSheet", "expected 20 blank rows");
  if (allowFilled) {
    if (protocol.timingSheet.outcomesEmpty !== false && protocol.timingSheet.outcomesEmpty !== true) {
      add("timing_outcomes_flag", "timingSheet.outcomesEmpty", "outcomesEmpty must be boolean");
    }
  } else {
    for (const row of emptyRows) {
      if (blankOutcomeFields(row).some((value) => value !== "")) {
        add("timing_outcome_not_empty", "timingSheet", `blank outcomes required for ${row.participantId}`);
      }
    }
  }
  const localeCounts = { en: 0, de: 0 };
  for (const row of emptyRows) {
    if (row.locale === "en" || row.locale === "de") localeCounts[row.locale] += 1;
  }
  if (localeCounts.en !== 10 || localeCounts.de !== 10) {
    add("timing_locale_balance", "timingSheet", "expected 10 en and 10 de rows");
  }

  for (const requiredId of REQUIRED_MATRIX_IDS) {
    const row = protocol.inputMatrix.find((candidate) => candidate.id === requiredId);
    if (!row) {
      add(`matrix_missing_row_${requiredId}`, "inputMatrix", `missing matrix row ${requiredId}`);
      continue;
    }
    if (!allowFilled && row.status !== "") {
      add(`matrix_status_not_empty_${requiredId}`, `inputMatrix.${requiredId}.status`, "matrix status must stay empty");
    }
    if (row.criticalTasks.length === 0) {
      add(`matrix_no_tasks_${requiredId}`, `inputMatrix.${requiredId}.criticalTasks`, "must reference critical tasks");
    }
    for (const taskId of row.criticalTasks) {
      if (!protocol.criticalTasks.some((task) => task.id === taskId)) {
        add(`matrix_unknown_task_${requiredId}_${taskId}`, `inputMatrix.${requiredId}.criticalTasks`, "unknown critical task");
      }
    }
  }
  for (const taskId of REQUIRED_CRITICAL_TASKS) {
    if (!protocol.criticalTasks.some((task) => task.id === taskId)) {
      add(`critical_task_missing_${taskId}`, "criticalTasks", `missing critical task ${taskId}`);
    }
  }
  for (const mode of REQUIRED_REVIEW_MODES) {
    const row = protocol.inputMatrix.find((candidate) => candidate.id === mode);
    if (row && !REQUIRED_CRITICAL_TASKS.every((taskId) => row.criticalTasks.includes(taskId))) {
      add(`matrix_mode_coverage_${mode}`, `inputMatrix.${mode}.criticalTasks`, "required mode must cover all critical tasks");
    }
  }
  const crossLanguage = protocol.inputMatrix.find((candidate) => candidate.id === "cross-language");
  if (!crossLanguage) add("cross_language_row_missing", "inputMatrix", "cross-language row required");

  if (protocol.scenario.scriptedDataOnly !== true) add("scenario_not_scripted", "scenario.scriptedDataOnly", "scripted data only");
  if (protocol.scenario.preserveLiterals !== true) add("literals_not_preserved", "scenario.preserveLiterals", "preserve literal quotes and units");

  if (protocol.thresholds.participantsRequired !== 20) add("threshold_participants_required", "thresholds", "expected 20 participants");
  if (protocol.thresholds.participantsCompleted !== 18) add("threshold_participants_completed", "thresholds", "expected at least 18 of 20");
  if (protocol.thresholds.citedRecallLimitSeconds !== 300) add("threshold_t1_limit", "thresholds", "cited recall limit must be 300 s");
  if (protocol.thresholds.correctionLimitSeconds !== 600) add("threshold_t2_limit", "thresholds", "correction limit must be 600 s");
  if (protocol.thresholds.wcag !== "WCAG 2.2 AA") add("wcag_mismatch", "thresholds.wcag", "expected WCAG 2.2 AA");
  if (protocol.thresholds.requiredReviewModes.join(",") !== REQUIRED_REVIEW_MODES.join(",")) {
    add("review_modes_mismatch", "thresholds.requiredReviewModes", "required review modes incomplete or changed");
  }
  if (protocol.thresholds.crossLanguageSeparate !== true) add("cross_language_not_separate", "thresholds.crossLanguageSeparate", "cross-language questions must be separate");
  if (protocol.thresholds.automatedChecksAloneSuffice !== false) add("automated_only_claim", "thresholds.automatedChecksAloneSuffice", "automated checks alone cannot claim conformance");
  if (protocol.thresholds.countTimeoutsAndAbandoned !== true) add("timeouts_not_counted", "thresholds.countTimeoutsAndAbandoned", "timeouts and abandoned trials stay in denominator");

  const rubric = protocol.failureRubric;
  if (rubric.predeclared !== true) add("rubric_not_predeclared", "failureRubric.predeclared", "rubric must be predeclared");
  if (!rubric.claimStatuses.includes("pass") || !rubric.claimStatuses.includes("fail") || !rubric.claimStatuses.includes("unmeasured")) {
    add("claim_statuses", "failureRubric.claimStatuses", "claim statuses must include pass, fail, unmeasured");
  }
  if (rubric.perParticipant.length === 0) add("rubric_no_criteria", "failureRubric.perParticipant", "per-participant criteria required");
  for (const criterion of rubric.perParticipant) {
    if (criterion.binary !== true) add(`rubric_not_binary_${criterion.id}`, "failureRubric.perParticipant", "criteria must be binary");
  }
  const gate = (id: string): Gate | undefined => rubric.gates.find((candidate) => candidate.id === id);
  const requiredGates = [
    "access-completion",
    "access-sample",
    "access-keyboard",
    "access-nvda",
    "access-voiceover",
    "access-zoom-200",
    "access-reduced-motion",
    "access-locales",
    "access-cross-language",
    "access-wcag",
    "access-unfinished",
  ];
  for (const id of requiredGates) {
    if (!gate(id)) add(`gate_missing_${id}`, "failureRubric.gates", `missing gate ${id}`);
  }
  const completion = gate("access-completion")?.threshold;
  if (
    !completion ||
    completion.participants !== 20 ||
    completion.required !== 18 ||
    completion.citedRecallLimitSeconds !== 300 ||
    completion.correctionLimitSeconds !== 600 ||
    completion.cleanStart !== true
  ) {
    add("gate_completion_threshold", "failureRubric.gates.access-completion", "completion gate must be 18/20 within 300 s / 600 s from clean start");
  }
  const sample = gate("access-sample")?.threshold;
  if (
    !sample ||
    sample.participants !== 20 ||
    sample.newParticipantsOnly !== true ||
    sample.exclusionsAllowed !== false
  ) {
    add("gate_sample_threshold", "failureRubric.gates.access-sample", "sample gate must keep 20 new participants with no exclusions");
  }
  const wcagGate = gate("access-wcag")?.threshold;
  if (
    !wcagGate ||
    wcagGate.level !== "WCAG 2.2 AA" ||
    wcagGate.manualReviewRequired !== true ||
    wcagGate.automatedChecksAloneSuffice !== false
  ) {
    add("gate_wcag_threshold", "failureRubric.gates.access-wcag", "WCAG gate must require manual 2.2 AA review and forbid automated-only claims");
  }
  const unfinishedGate = gate("access-unfinished")?.threshold;
  if (!unfinishedGate || unfinishedGate.documentUnfinishedTasks !== true || unfinishedGate.missingEvidence !== "unmeasured") {
    add("gate_unfinished_threshold", "failureRubric.gates.access-unfinished", "unfinished tasks must be documented and missing evidence unmeasured");
  }
  if (gate("access-cross-language")?.threshold.separate !== true) {
    add("gate_cross_language_threshold", "failureRubric.gates.access-cross-language", "cross-language check must be separate");
  }
  const modeGateIds: Record<(typeof REQUIRED_REVIEW_MODES)[number], string> = {
    keyboard: "access-keyboard",
    nvda: "access-nvda",
    voiceover: "access-voiceover",
    "zoom-200": "access-zoom-200",
    "reduced-motion": "access-reduced-motion",
    "locale-en": "access-locales",
    "locale-de": "access-locales",
  };
  for (const mode of REQUIRED_REVIEW_MODES) {
    const modeGateId = modeGateIds[mode];
    const threshold = gate(modeGateId)?.threshold;
    if (!threshold || !(threshold.modes as string[] | undefined)?.includes(mode)) {
      add(`gate_mode_threshold_${mode}`, `failureRubric.gates.${modeGateId}`, "mode gate missing required mode");
    }
  }

  return findings;
}

function parseBooleanField(value: string): boolean | undefined {
  if (value === "true") return true;
  if (value === "false") return false;
  return undefined;
}

function parseNumberField(value: string): number | undefined {
  if (value.trim() === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function timestampDiffSeconds(start: string, end: string): number | undefined {
  const startMs = Date.parse(start);
  const endMs = Date.parse(end);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return undefined;
  if (endMs < startMs) return undefined;
  return (endMs - startMs) / 1000;
}

export function evaluateTimingSheet(
  rows: TimingRow[],
  protocol: StudyProtocol = STUDY_PROTOCOL,
): TimingEvaluation {
  const required = protocol.thresholds.participantsCompleted;
  const expectedRows = createTimingSheetRows(protocol);
  const issues: string[] = [];
  const unfinished: Array<{ participantId: string; reason: string }> = [];
  if (rows.length !== expectedRows.length) {
    issues.push(`row_count:${rows.length}:expected_${expectedRows.length}`);
  }
  const seen = new Set<string>();
  let allBlank = true;
  let completedBoth = 0;
  let measuredRows = 0;
  let blockedByEvidence = false;

  rows.forEach((row, index) => {
    const expected = expectedRows[index];
    if (!expected || row.participantId !== expected.participantId) {
      issues.push(`participant_order:${index}:${row.participantId}`);
    }
    if (seen.has(row.participantId)) issues.push(`duplicate_participant:${row.participantId}`);
    seen.add(row.participantId);
    if (!expected || row.locale !== expected.locale) {
      issues.push(`locale_mismatch:${row.participantId}:${row.locale}`);
    }

    const outcomes = blankOutcomeFields(row);
    if (outcomes.every((value) => value === "")) {
      issues.push(`blank_row:${row.participantId}`);
      return;
    }
    allBlank = false;
    measuredRows += 1;

    const requiredText: Array<keyof TimingRow> = [
      "citedRecallCleanStartConfirmed",
      "citedRecallStartUtc",
      "citedRecallEndUtc",
      "citedRecallSeconds",
      "citedRecallCompleted",
      "citedRecallCitationVerified",
      "correctionCleanStartConfirmed",
      "correctionStartUtc",
      "correctionEndUtc",
      "correctionSeconds",
      "correctionCompleted",
      "correctionPreviewCancelVerified",
      "correctionEffectVerified",
      "moderatorNudges",
    ];
    const missingField = requiredText.find((key) => (row[key] as string).trim() === "");
    if (missingField) {
      issues.push(`missing_field:${row.participantId}:${missingField}`);
      return;
    }

    const t1CleanStart = parseBooleanField(row.citedRecallCleanStartConfirmed);
    const t2CleanStart = parseBooleanField(row.correctionCleanStartConfirmed);
    const t1Completed = parseBooleanField(row.citedRecallCompleted);
    const t1Citation = parseBooleanField(row.citedRecallCitationVerified);
    const t2Completed = parseBooleanField(row.correctionCompleted);
    const t2PreviewCancel = parseBooleanField(row.correctionPreviewCancelVerified);
    const t2Effect = parseBooleanField(row.correctionEffectVerified);
    const t1Seconds = parseNumberField(row.citedRecallSeconds);
    const t2Seconds = parseNumberField(row.correctionSeconds);
    const nudges = parseNumberField(row.moderatorNudges);
    if (
      t1CleanStart === undefined ||
      t2CleanStart === undefined ||
      t1Completed === undefined ||
      t1Citation === undefined ||
      t2Completed === undefined ||
      t2PreviewCancel === undefined ||
      t2Effect === undefined ||
      t1Seconds === undefined ||
      t2Seconds === undefined ||
      nudges === undefined
    ) {
      issues.push(`invalid_field:${row.participantId}`);
      return;
    }
    if (nudges < 0 || t1Seconds < 0 || t2Seconds < 0) {
      issues.push(`negative_value:${row.participantId}`);
      return;
    }
    const t1Diff = timestampDiffSeconds(row.citedRecallStartUtc, row.citedRecallEndUtc);
    const t2Diff = timestampDiffSeconds(row.correctionStartUtc, row.correctionEndUtc);
    if (t1Diff === undefined || Math.abs(t1Diff - t1Seconds) > 1) {
      issues.push(`invalid_timing:${row.participantId}:cited_recall`);
      blockedByEvidence = true;
    }
    if (t2Diff === undefined || Math.abs(t2Diff - t2Seconds) > 1) {
      issues.push(`invalid_timing:${row.participantId}:correction`);
      blockedByEvidence = true;
    }

    const t1Pass =
      t1Completed &&
      t1Citation &&
      t1Seconds <= protocol.thresholds.citedRecallLimitSeconds;
    const t2Pass =
      t2Completed &&
      t2PreviewCancel &&
      t2Effect &&
      t2Seconds <= protocol.thresholds.correctionLimitSeconds;
    const noDeviation = row.protocolDeviation.trim() === "";
    const completes = t1CleanStart && t2CleanStart && t1Pass && t2Pass && noDeviation;
    const computedFlag = completes ? "true" : "false";
    if (row.bothWithinLimits !== "" && row.bothWithinLimits !== computedFlag) {
      issues.push(`both_within_limits_mismatch:${row.participantId}`);
      blockedByEvidence = true;
    }
    if (completes) {
      completedBoth += 1;
    } else {
      const reasons: string[] = [];
      if (!t1CleanStart) reasons.push("cited_recall_clean_start_not_confirmed");
      if (!t2CleanStart) reasons.push("correction_clean_start_not_confirmed");
      if (!t1Completed || !t1Citation) reasons.push("cited_recall_incomplete");
      if (t1Seconds > protocol.thresholds.citedRecallLimitSeconds) reasons.push("cited_recall_over_limit");
      if (!t2Completed || !t2PreviewCancel || !t2Effect) reasons.push("correction_incomplete");
      if (t2Seconds > protocol.thresholds.correctionLimitSeconds) reasons.push("correction_over_limit");
      if (!noDeviation) reasons.push(`protocol_deviation:${row.protocolDeviation}`);
      unfinished.push({ participantId: row.participantId, reason: reasons.join(";") || "incomplete" });
      if (row.unfinishedTasks.trim() === "") {
        issues.push(`undocumented_unfinished:${row.participantId}`);
        blockedByEvidence = true;
      }
    }
  });

  for (const row of expectedRows) {
    if (!seen.has(row.participantId)) issues.push(`missing_participant:${row.participantId}`);
  }

  let status: ClaimStatus;
  if (allBlank || measuredRows === 0) {
    status = "unmeasured";
  } else if (issues.length > 0 || blockedByEvidence) {
    status = "unmeasured";
  } else {
    status = completedBoth >= required ? "pass" : "fail";
  }
  return {
    status,
    participants: rows.length,
    completedBothWithinLimits: completedBoth,
    required,
    unfinished,
    issues,
  };
}

export function evaluateAccessQualification(
  protocol: StudyProtocol,
  rows: TimingRow[],
): AccessQualification {
  const findings = validateProtocol(protocol, { allowFilled: true });
  const timing = evaluateTimingSheet(rows, protocol);
  const statuses = protocol.inputMatrix.map((row) => row.status);
  const matrix = {
    pass: statuses.filter((status) => status === "pass").length,
    fail: statuses.filter((status) => status === "fail").length,
    unmeasured: statuses.filter((status) => status !== "pass" && status !== "fail").length,
  };
  let claim: ClaimStatus;
  if (findings.length > 0 || timing.status === "fail" || matrix.fail > 0) {
    claim = "fail";
  } else if (timing.status === "unmeasured" || matrix.unmeasured > 0 || matrix.pass === 0) {
    claim = "unmeasured";
  } else {
    claim = "pass";
  }
  return { claim, timing, matrix, findings };
}
