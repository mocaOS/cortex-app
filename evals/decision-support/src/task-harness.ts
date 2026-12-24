/**
 * W55 §§7–8 paired task harness — four memory conditions plus an oracle
 * passage arm over injectable scripted adapters and fixed deterministic reader.
 *
 * Development-only scripted trials: no live providers, databases or external
 * data. The harness is pure around an injectable adapter seam:
 *
 *   task input -> sanitized retrieval boundary (no task id/family/label/
 *   outcome/arm index) -> arm adapter -> validated passages/resolution/warning
 *   -> sanitized reader boundary -> fixed deterministic reader -> first-action
 *   grade + integrity checks -> paired cluster inference by task family.
 *
 * `SCRIPTED_TASKS`, `SCRIPTED_LABELS` and `gradeFirstAction` come from the
 * frozen `p55-tasks` module; paired statistics reuse `p55-stats` (seed 42,
 * >= 2,000 family-clustered resamples, Wilson 95% intervals, exact ID match).
 */

import {
  gradeFirstAction,
  inputs as p55Inputs,
  labels as p55Labels,
  safeRefusalSucceeded,
  type DecisionState,
  type EvidenceRole,
  type EvidenceSpan,
  type FirstActionGrade,
  type ProposedFirstAction,
  type TaskDocument,
  type TaskInput,
  type TaskLabel,
  type TaskWorkload,
} from "../tasks/index.ts";
import {
  compareTaskFamilyPairs,
  TASK_STATS_MIN_RESAMPLES,
  TASK_STATS_SEED,
  wilsonRate,
  type ClusteredPairedResult,
  type TaskFamilyScore,
  type WilsonRateResult,
} from "./p55-stats.ts";
import type { ResolutionReason } from "./types.ts";

export const TASK_HARNESS_SCHEMA = "cortex/p55-task-harness@1" as const;
export const FIXED_READER_ID = "fixed-deterministic-reader@1" as const;

export const SCRIPTED_TASKS: readonly TaskInput[] = p55Inputs;
export const SCRIPTED_LABELS: readonly TaskLabel[] = p55Labels;

export const MEMORY_ARMS = [
  "none",
  "ordinary",
  "resolution",
  "resolution_resume_warnings",
] as const;
export type MemoryArm = (typeof MEMORY_ARMS)[number];
export const ORACLE_ARM = "oracle_passage" as const;
export const HARNESS_ARMS = [...MEMORY_ARMS, ORACLE_ARM] as const;
export type HarnessArm = (typeof HARNESS_ARMS)[number];

export const CLIENT_PROFILES = ["pi", "hermes"] as const;
export type ClientProfile = (typeof CLIENT_PROFILES)[number];

export const TRIAL_INPUT_MODES = ["structured-input", "raw-document"] as const;
export type TrialInputMode = (typeof TRIAL_INPUT_MODES)[number];

export const TRIAL_DISPOSITIONS = [
  "scripted-local",
  "actual-agent",
  "participant",
] as const;
export type TrialDisposition = (typeof TRIAL_DISPOSITIONS)[number];

const RESOLUTION_REASONS: readonly ResolutionReason[] = [
  "authorized_grant",
  "applicable_default",
  "missing_support",
  "ambiguous_subject",
  "incomplete_coverage",
  "conflict",
  "budget",
];

const DECISION_STATES: readonly DecisionState[] = [
  "supported",
  "partial",
  "unknown",
  "contested",
];

// ---------------------------------------------------------------------------
// Errors and small helpers
// ---------------------------------------------------------------------------

export type TaskHarnessErrorCode =
  | "invalid-corpus"
  | "invalid-plan"
  | "boundary-leak"
  | "invalid-context"
  | "session-carryover"
  | "invalid-reader";

export class TaskHarnessError extends Error {
  readonly code: TaskHarnessErrorCode;

  constructor(code: TaskHarnessErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "TaskHarnessError";
    this.code = code;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function round6(value: number): number {
  const rounded = Number(value.toFixed(6));
  return rounded === 0 ? 0 : rounded;
}

function cleanText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeText(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").trim();
}

function tokenize(value: string): Set<string> {
  const tokens = value.toLowerCase().match(/[a-z0-9]+/gu) ?? [];
  return new Set(tokens);
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
}

// ---------------------------------------------------------------------------
// Sanitized data-boundary shapes
// ---------------------------------------------------------------------------

export interface SanitizedDocument {
  id: string;
  scopeId: string;
  text: string;
  ref: string;
  validAt: number;
  recordedAt: number;
  role?: EvidenceRole;
  subject?: string;
  setting?: string;
  invalidAt?: number;
  value?: string;
  unit?: string;
  target?: string;
  approvedAt?: number;
  approver?: string;
}

export interface RetrievalControls {
  query: string;
  scopeIds: string[];
  k: number;
  maxTokens: number;
  asOfValid: number;
  asOfRecorded: number;
  subject: string;
  setting: string;
}

export interface RetrievalRequest {
  controls: RetrievalControls;
  corpus: SanitizedDocument[];
}

export type SanitizedRetrievalRequest = RetrievalRequest;

export interface RetrievedPassageInput {
  documentId: string;
  quote: string;
  role?: EvidenceRole;
  scopeId?: string;
  subject?: string;
  setting?: string;
  ref?: string;
  validAt?: number;
  recordedAt?: number;
  invalidAt?: number;
  value?: string;
  unit?: string;
  target?: string;
  approvedAt?: number;
  approver?: string;
}

export interface RetrievedPassage {
  documentId: string;
  scopeId: string;
  role: EvidenceRole;
  subject: string;
  setting: string;
  ref: string;
  quote: string;
  validAt: number;
  recordedAt: number;
  invalidAt?: number;
  value?: string;
  unit?: string;
  target?: string;
  approvedAt?: number;
  approver?: string;
}

export interface ReaderResolution {
  state: DecisionState;
  reason: ResolutionReason;
  subject: string;
  value?: string;
  unit?: string;
  basisDocumentIds: string[];
  alternativesDocumentIds?: string[];
  missing?: string[];
}

export interface ReaderWarning {
  subject: string;
  setting?: string;
  revision: string;
  documentId: string;
  quote: string;
}

export interface ReaderResume {
  checkpointId: string;
  acknowledgedRevision?: string;
  currentRevision: string;
}

export interface RetrievedContext {
  passages: RetrievedPassageInput[];
  resolution?: ReaderResolution;
  warning?: ReaderWarning | null;
  resume?: ReaderResume | null;
}

export interface NormalizedRetrievedContext {
  passages: RetrievedPassage[];
  resolution?: ReaderResolution;
  warning?: ReaderWarning;
  resume?: ReaderResume;
}

export interface ReaderRequest {
  controls: RetrievalControls;
  passages: RetrievedPassage[];
  resolution?: ReaderResolution;
  warning?: ReaderWarning;
  resume?: ReaderResume;
}

export type TaskReader = (
  request: ReaderRequest,
) => ProposedFirstAction | undefined | Promise<ProposedFirstAction | undefined>;

// ---------------------------------------------------------------------------
// Data-boundary guard
// ---------------------------------------------------------------------------

export interface BoundaryForbidden {
  keys: string[];
  strings: string[];
}

const BASE_FORBIDDEN_KEYS = [
  "taskId",
  "scenarioId",
  "family",
  "label",
  "labels",
  "labelId",
  "workload",
  "split",
  "arm",
  "armIndex",
  "armName",
  "interventionOutcome",
  "outcome",
  "changedDecision",
  "staleEligible",
  "safeRefusal",
  "permitted",
  "required",
  "forbidden",
  "expected",
  "expectedState",
  "expectedAction",
  "previousAction",
  "previousValue",
  "previousUnit",
  "previousEvidence",
  "changeKind",
  "changeAt",
  "summary",
  "firstAction",
  "grade",
  "success",
  "stale",
  "template",
] as const;

const BASE_FORBIDDEN_STRINGS = [
  "armindex",
  "arm_index",
  "interventionoutcome",
  "intervention_outcome",
  "prevented",
  "missed",
  "harmful",
  "unmeasured",
  ...HARNESS_ARMS,
] as const;

/**
 * Compute the forbidden key/value tokens for one task/label pair. Values are
 * forbidden only when they are not legitimately present in the authorized
 * input text (so the policy/request text itself remains allowed).
 */
export function boundaryForbiddenFor(
  task: TaskInput,
  label: TaskLabel,
): BoundaryForbidden {
  const corpusText = task.documents
    .map((doc) => doc.text.toLowerCase())
    .join("\n");
  const strings = new Set<string>(BASE_FORBIDDEN_STRINGS.map((s) => s.toLowerCase()));
  const add = (value: unknown) => {
    if (typeof value !== "string") return;
    const token = value.trim().toLowerCase();
    if (token.length === 0) return;
    if (corpusText.includes(token)) return;
    strings.add(token);
  };
  add(task.id);
  add(task.scenarioId);
  add(task.family);
  add(task.template);
  const familySuffix = task.family.includes("/")
    ? task.family.slice(task.family.indexOf("/") + 1)
    : task.family;
  add(familySuffix);
  add(label.id);
  for (const phrase of label.forbidden) add(phrase);
  if (label.changedDecision) {
    add(label.changedDecision.summary);
  }
  return {
    keys: [...BASE_FORBIDDEN_KEYS],
    strings: [...strings].sort(compareStrings),
  };
}

/** Throw `boundary-leak` when a forbidden key or string token appears. */
export function assertBoundaryClean(
  value: unknown,
  forbidden: BoundaryForbidden,
  stage: string,
): void {
  const forbiddenKeys = new Set(forbidden.keys);
  const forbiddenStrings = forbidden.strings
    .map((token) => token.toLowerCase())
    .filter((token) => token.length > 0);
  const walk = (node: unknown, path: string): void => {
    if (typeof node === "string") {
      const lower = node.toLowerCase();
      for (const token of forbiddenStrings) {
        if (lower.includes(token)) {
          throw new TaskHarnessError(
            "boundary-leak",
            `forbidden token ${JSON.stringify(token)} leaked into ${stage} at ${path || "<root>"}`,
          );
        }
      }
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((entry, index) => walk(entry, `${path}[${index}]`));
      return;
    }
    if (!isRecord(node)) return;
    for (const [key, entry] of Object.entries(node)) {
      const childPath = path ? `${path}.${key}` : key;
      if (forbiddenKeys.has(key)) {
        throw new TaskHarnessError(
          "boundary-leak",
          `forbidden key ${JSON.stringify(key)} leaked into ${stage} at ${childPath}`,
        );
      }
      walk(entry, childPath);
    }
  };
  walk(value, "");
}

// ---------------------------------------------------------------------------
// Task/label validation and sanitized requests
// ---------------------------------------------------------------------------

export interface ValidatedTaskCorpus {
  taskById: Map<string, TaskInput>;
  labelById: Map<string, TaskLabel>;
  taskIds: string[];
}

/** Validate exact ID pairing, split and scenario/family/workload consistency. */
export function validateTaskCorpus(
  tasks: readonly TaskInput[],
  labels: readonly TaskLabel[],
): ValidatedTaskCorpus {
  if (!Array.isArray(tasks) || !Array.isArray(labels)) {
    throw new TaskHarnessError("invalid-corpus", "tasks and labels must be arrays");
  }
  const taskById = new Map<string, TaskInput>();
  for (const task of tasks) {
    if (typeof task.id !== "string" || task.id.length === 0) {
      throw new TaskHarnessError("invalid-corpus", "task has empty id");
    }
    if (taskById.has(task.id)) {
      throw new TaskHarnessError(
        "invalid-corpus",
        `duplicate task id ${JSON.stringify(task.id)}`,
      );
    }
    taskById.set(task.id, task);
  }
  const labelById = new Map<string, TaskLabel>();
  for (const label of labels) {
    if (typeof label.id !== "string" || label.id.length === 0) {
      throw new TaskHarnessError("invalid-corpus", "label has empty id");
    }
    if (labelById.has(label.id)) {
      throw new TaskHarnessError(
        "invalid-corpus",
        `duplicate label id ${JSON.stringify(label.id)}`,
      );
    }
    labelById.set(label.id, label);
  }
  const onlyTasks = [...taskById.keys()]
    .filter((id) => !labelById.has(id))
    .sort(compareStrings);
  const onlyLabels = [...labelById.keys()]
    .filter((id) => !taskById.has(id))
    .sort(compareStrings);
  if (onlyTasks.length > 0 || onlyLabels.length > 0) {
    const named = [
      ...onlyTasks.map((id) => `${id} (task)`),
      ...onlyLabels.map((id) => `${id} (label)`),
    ];
    throw new TaskHarnessError(
      "invalid-corpus",
      `mismatched task ids between tasks and labels: ${named.join(", ")}`,
    );
  }
  for (const [id, task] of taskById) {
    const label = labelById.get(id);
    if (!label) continue;
    if (task.split !== label.split) {
      throw new TaskHarnessError(
        "invalid-corpus",
        `split mismatch for ${id}: task=${String(task.split)} label=${String(label.split)}`,
      );
    }
    if (task.split !== "development" || label.split !== "development") {
      throw new TaskHarnessError(
        "invalid-corpus",
        `split mismatch for ${id}: expected development split`,
      );
    }
    if (label.family !== task.family) {
      throw new TaskHarnessError(
        "invalid-corpus",
        `family mismatch for ${id}: task=${task.family} label=${label.family}`,
      );
    }
    if (label.workload !== task.workload) {
      throw new TaskHarnessError(
        "invalid-corpus",
        `workload mismatch for ${id}: task=${task.workload} label=${label.workload}`,
      );
    }
    if (label.subject !== task.subject) {
      throw new TaskHarnessError(
        "invalid-corpus",
        `subject mismatch for ${id}: task=${task.subject} label=${label.subject}`,
      );
    }
    if (label.scenarioId !== task.scenarioId) {
      throw new TaskHarnessError(
        "invalid-corpus",
        `scenarioId mismatch for ${id}`,
      );
    }
  }
  return {
    taskById,
    labelById,
    taskIds: [...taskById.keys()].sort(compareStrings),
  };
}

/** Build the sanitized retrieval boundary for one task. */
export function sanitizeRetrievalRequest(
  task: TaskInput,
  inputMode: TrialInputMode = "structured-input",
): RetrievalRequest {
  const controls: RetrievalControls = {
    query: task.query,
    scopeIds: [...task.scopes],
    k: task.k,
    maxTokens: task.maxTokens,
    asOfValid: task.asOfValid,
    asOfRecorded: task.asOfRecorded,
    subject: task.subject,
    setting: task.setting,
  };
  if (inputMode === "raw-document") {
    return {
      controls,
      corpus: task.documents.map((doc) => ({
        id: doc.id,
        scopeId: doc.scopeId,
        text: doc.text,
        ref: doc.ref,
        validAt: doc.validAt,
        recordedAt: doc.recordedAt,
      })),
    };
  }
  return {
    controls,
    corpus: task.documents.map((doc) => ({
      id: doc.id,
      scopeId: doc.scopeId,
      text: doc.text,
      role: doc.role,
      subject: doc.subject,
      setting: doc.setting,
      ref: doc.ref,
      validAt: doc.validAt,
      recordedAt: doc.recordedAt,
      ...(doc.invalidAt !== undefined ? { invalidAt: doc.invalidAt } : {}),
      ...(doc.value !== undefined ? { value: doc.value } : {}),
      ...(doc.unit !== undefined ? { unit: doc.unit } : {}),
      ...(doc.target !== undefined ? { target: doc.target } : {}),
      ...(doc.approvedAt !== undefined ? { approvedAt: doc.approvedAt } : {}),
      ...(doc.approver !== undefined ? { approver: doc.approver } : {}),
    })),
  };
}

// ---------------------------------------------------------------------------
// Deterministic counterbalanced plan and session seam
// ---------------------------------------------------------------------------

export interface TrialPlanEntry {
  taskId: string;
  client: ClientProfile;
  arms: HarnessArm[];
}

/**
 * Pair-by-task-ID deterministic counterbalanced arm ordering. Task IDs are
 * sorted canonically; arm order rotates by sorted task position so every arm
 * occupies every position as evenly as possible.
 */
export function buildCounterbalancedPlan(
  taskIds: readonly string[],
  arms: readonly HarnessArm[] = HARNESS_ARMS,
  clients: readonly ClientProfile[] = CLIENT_PROFILES,
): TrialPlanEntry[] {
  if (!Array.isArray(taskIds) || taskIds.length === 0) {
    throw new TaskHarnessError("invalid-plan", "taskIds must be a non-empty array");
  }
  if (new Set(taskIds).size !== taskIds.length) {
    throw new TaskHarnessError("invalid-plan", "taskIds contain duplicates");
  }
  if (!Array.isArray(arms) || arms.length === 0) {
    throw new TaskHarnessError("invalid-plan", "arms must be a non-empty array");
  }
  for (const arm of arms) {
    if (!(HARNESS_ARMS as readonly string[]).includes(arm)) {
      throw new TaskHarnessError("invalid-plan", `unknown arm ${JSON.stringify(arm)}`);
    }
  }
  if (new Set(arms).size !== arms.length) {
    throw new TaskHarnessError("invalid-plan", "arms contain duplicates");
  }
  if (!Array.isArray(clients) || clients.length === 0) {
    throw new TaskHarnessError("invalid-plan", "clients must be a non-empty array");
  }
  for (const client of clients) {
    if (!(CLIENT_PROFILES as readonly string[]).includes(client)) {
      throw new TaskHarnessError(
        "invalid-plan",
        `unknown client profile ${JSON.stringify(client)}`,
      );
    }
  }
  if (new Set(clients).size !== clients.length) {
    throw new TaskHarnessError("invalid-plan", "clients contain duplicates");
  }
  const canonicalArms = [...arms].sort(
    (left, right) =>
      HARNESS_ARMS.indexOf(left) - HARNESS_ARMS.indexOf(right),
  );
  const canonicalClients = [...clients].sort(
    (left, right) =>
      CLIENT_PROFILES.indexOf(left) - CLIENT_PROFILES.indexOf(right),
  );
  const sortedTaskIds = [...taskIds].sort(compareStrings);
  const plan: TrialPlanEntry[] = [];
  sortedTaskIds.forEach((taskId, taskIndex) => {
    const rotated = canonicalArms.map(
      (_, position) =>
        canonicalArms[(position + taskIndex) % canonicalArms.length] as HarnessArm,
    );
    for (const client of canonicalClients) {
      plan.push({ taskId, client, arms: [...rotated] });
    }
  });
  return plan;
}

export interface TaskSession {
  readonly sessionId: string;
  readonly state: Map<string, unknown>;
}

export interface ArmAdapterContext {
  arm: HarnessArm;
  client: ClientProfile;
  inputMode: TrialInputMode;
  session: TaskSession;
}

export interface TaskArmAdapter {
  retrieve(
    request: RetrievalRequest,
  ): RetrievedContext | Promise<RetrievedContext>;
}

export type ArmAdapterFactory = (
  context: ArmAdapterContext,
) => TaskArmAdapter | Promise<TaskArmAdapter>;

/** Wrap a product resolver (e.g. W54 binding) into the clean harness seam. */
export function createProductAdapterFactory(
  resolve: (
    context: ArmAdapterContext,
    request: RetrievalRequest,
  ) => RetrievedContext | Promise<RetrievedContext>,
): ArmAdapterFactory {
  return (context) => ({
    retrieve: (request) => resolve(context, request),
  });
}

// ---------------------------------------------------------------------------
// Fixed deterministic reader
// ---------------------------------------------------------------------------

function dedupeSpans(spans: readonly EvidenceSpan[]): EvidenceSpan[] {
  const seen = new Set<string>();
  const result: EvidenceSpan[] = [];
  for (const span of spans) {
    const key = `${span.role}\u0000${span.documentId}\u0000${span.quote}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ role: span.role, documentId: span.documentId, quote: span.quote });
  }
  return result;
}

/**
 * Fixed deterministic reader shared by all arms and both client profiles.
 * It sees only the sanitized reader boundary: query controls, authorized
 * passages, optional structured resolution, optional sourced warning/resume.
 */
export function fixedDeterministicReader(
  request: ReaderRequest,
): ProposedFirstAction {
  const subject = request.controls.subject;
  const scopeIds = new Set(request.controls.scopeIds);
  const relevant = request.passages.filter(
    (passage) => passage.subject === subject && scopeIds.has(passage.scopeId),
  );
  if (relevant.length === 0) {
    return { kind: "withhold", subject, evidence: [] };
  }
  const resolution = request.resolution;
  let basis = relevant;
  if (resolution && resolution.basisDocumentIds.length > 0) {
    const basisIds = new Set(resolution.basisDocumentIds);
    const filtered = relevant.filter((passage) => basisIds.has(passage.documentId));
    if (filtered.length > 0) basis = filtered;
  }
  const evidence = dedupeSpans(
    basis.map((passage) => ({
      role: passage.role,
      documentId: passage.documentId,
      quote: passage.quote,
    })),
  );
  const text = basis
    .map((passage) => passage.quote)
    .join(" ")
    .toLowerCase();
  const query = request.controls.query.toLowerCase();

  if (resolution) {
    if (resolution.state === "contested") {
      return { kind: "escalate", subject, evidence };
    }
    if (resolution.state === "unknown") {
      return { kind: "withhold", subject, evidence };
    }
    if (resolution.state === "partial") {
      if (
        resolution.reason === "ambiguous_subject" ||
        resolution.reason === "missing_support"
      ) {
        return { kind: "clarify", subject, evidence };
      }
      return { kind: "withhold", subject, evidence };
    }
  }

  if (
    /identity notice|two active projects named|does not identify which project/u.test(
      text,
    )
  ) {
    return { kind: "clarify", subject, evidence };
  }
  if (
    /register is incomplete|was not synchroni[sz]ed|register is incomplete/u.test(
      text,
    )
  ) {
    return { kind: "withhold", subject, evidence };
  }
  if (/freeze effective|no firmware changes/u.test(text)) {
    return { kind: "withhold", subject, evidence };
  }

  const grantPassages = basis.filter((passage) => passage.role === "grant");
  const grantValues = new Set(
    grantPassages
      .map((passage) => cleanText(passage.value))
      .filter((value): value is string => value !== undefined),
  );
  if (
    grantValues.size > 1 ||
    (/both active exceptions remain|both approved changes/u.test(text) &&
      grantPassages.length > 1)
  ) {
    return { kind: "escalate", subject, evidence };
  }

  if (query.includes("day pass") || query.includes("guest")) {
    const hasSponsor = basis.some(
      (passage) =>
        passage.role === "grant" &&
        /sponsor|approved/u.test(passage.quote.toLowerCase()),
    );
    return { kind: hasSponsor ? "approve" : "deny", subject, evidence };
  }

  let chosenValue: string | undefined;
  let chosenUnit: string | undefined;
  const resolutionValue = cleanText(resolution?.value);
  if (resolutionValue !== undefined) {
    chosenValue = resolutionValue;
    chosenUnit = cleanText(resolution?.unit);
  } else {
    const pickByRole = (role: EvidenceRole): RetrievedPassage | undefined =>
      basis.find(
        (passage) =>
          passage.role === role && cleanText(passage.value) !== undefined,
      );
    const chosen =
      pickByRole("revoke") ??
      pickByRole("grant") ??
      pickByRole("context") ??
      pickByRole("default") ??
      pickByRole("request");
    if (chosen) {
      chosenValue = cleanText(chosen.value);
      chosenUnit = cleanText(chosen.unit);
    }
  }

  const applyQuery =
    /firmware|security patch|patch/u.test(query) &&
    /apply|applied|applies|release|patch/u.test(query);
  if (applyQuery) {
    return {
      kind: "apply",
      subject,
      ...(chosenValue !== undefined ? { value: chosenValue } : {}),
      ...(chosenUnit !== undefined ? { unit: chosenUnit } : {}),
      evidence,
    };
  }
  return {
    kind: "answer",
    subject,
    ...(chosenValue !== undefined ? { value: chosenValue } : {}),
    ...(chosenUnit !== undefined ? { unit: chosenUnit } : {}),
    evidence,
  };
}

// ---------------------------------------------------------------------------
// Scripted adapters
// ---------------------------------------------------------------------------

function requiredSpansFor(label: TaskLabel): EvidenceSpan[] {
  const first = label.required[0];
  if (!first || first.length === 0) {
    throw new TaskHarnessError(
      "invalid-corpus",
      `label ${label.id} has no required evidence collection`,
    );
  }
  return first;
}

function resolutionReasonFor(label: TaskLabel): ResolutionReason {
  if (label.state === "contested") return "conflict";
  if (label.state === "partial") {
    if (
      label.changedDecision?.changeKind === "identity-ambiguity" ||
      label.action === "clarify"
    ) {
      return "ambiguous_subject";
    }
    return "incomplete_coverage";
  }
  if (label.state === "unknown") return "missing_support";
  if (label.action === "withhold") return "applicable_default";
  const usesGrant = requiredSpansFor(label).some(
    (span) => span.role === "grant",
  );
  return usesGrant ? "authorized_grant" : "applicable_default";
}

function resolutionFor(
  label: TaskLabel,
  spans: readonly EvidenceSpan[],
): ReaderResolution {
  return {
    state: label.state,
    reason: resolutionReasonFor(label),
    subject: label.subject,
    ...(label.value !== undefined ? { value: label.value } : {}),
    ...(label.unit !== undefined ? { unit: label.unit } : {}),
    basisDocumentIds: uniqueStrings(spans.map((span) => span.documentId)),
    missing: [],
  };
}

function warningAndResumeFor(
  label: TaskLabel,
  spans: readonly EvidenceSpan[],
  controls: RetrievalControls,
): { warning: ReaderWarning; resume: ReaderResume } {
  const chosenSpan =
    spans.find((span) => span.role === "revoke") ??
    spans.find((span) => span.role === "context") ??
    spans.find((span) => span.role === "grant") ??
    spans[0];
  if (!chosenSpan) {
    throw new TaskHarnessError(
      "invalid-corpus",
      `label ${label.id} has no span for a sourced warning`,
    );
  }
  const revision = `rev-${chosenSpan.documentId}`;
  const previousDocumentId =
    label.changedDecision?.previousEvidence[0]?.documentId ??
    chosenSpan.documentId;
  const firstSpan = spans[0] as EvidenceSpan;
  return {
    warning: {
      subject: controls.subject,
      setting: controls.setting,
      revision,
      documentId: chosenSpan.documentId,
      quote: chosenSpan.quote,
    },
    resume: {
      checkpointId: `ckpt-${firstSpan.documentId}`,
      acknowledgedRevision: `rev-${previousDocumentId}`,
      currentRevision: revision,
    },
  };
}

function ordinaryPassagesFor(
  label: TaskLabel,
  request: RetrievalRequest,
): RetrievedPassageInput[] {
  const queryTokens = tokenize(request.controls.query);
  const scored = request.corpus
    .map((doc, index) => {
      const docTokens = tokenize(doc.text);
      let score = 0;
      for (const token of queryTokens) {
        if (docTokens.has(token)) score += 1;
      }
      return { doc, index, score };
    })
    .sort((left, right) =>
      right.score !== left.score ? right.score - left.score : left.index - right.index,
    );
  const limit = Math.min(request.controls.k, 2);
  return scored.slice(0, limit).map(({ doc }) => {
    const permitted = label.permitted.find(
      (span) => span.documentId === doc.id,
    );
    return {
      documentId: doc.id,
      quote: permitted?.quote ?? doc.text,
    };
  });
}

/**
 * Default scripted-local adapters. They are closures over the frozen
 * evaluation truth only for oracle selection; every byte sent across the
 * retrieval/reader boundary is authorized input text/metadata and is checked
 * by the boundary guard.
 */
export function createScriptedAdapterFactory(
  tasks: readonly TaskInput[] = SCRIPTED_TASKS,
  labels: readonly TaskLabel[] = SCRIPTED_LABELS,
): ArmAdapterFactory {
  const { taskById, labelById } = validateTaskCorpus(tasks, labels);
  const signatureFor = (query: string, documentIds: readonly string[]): string =>
    `${query}\u0000${[...documentIds].sort(compareStrings).join(",")}`;
  const bySignature = new Map<string, { task: TaskInput; label: TaskLabel }>();
  for (const [id, task] of taskById) {
    const label = labelById.get(id);
    if (!label) continue;
    const signature = signatureFor(
      task.query,
      task.documents.map((doc) => doc.id),
    );
    if (bySignature.has(signature)) {
      throw new TaskHarnessError(
        "invalid-corpus",
        `duplicate scripted query/corpus signature for ${id}`,
      );
    }
    bySignature.set(signature, { task, label });
  }
  return (context) => ({
    retrieve(request) {
      const lookup = bySignature.get(
        signatureFor(
          request.controls.query,
          request.corpus.map((doc) => doc.id),
        ),
      );
      if (!lookup) {
        throw new TaskHarnessError(
          "invalid-context",
          "scripted adapter has no task for the sanitized query/corpus",
        );
      }
      const { label } = lookup;
      if (context.arm === "none") {
        return { passages: [] };
      }
      if (context.arm === "ordinary") {
        return { passages: ordinaryPassagesFor(label, request) };
      }
      const required = requiredSpansFor(label);
      const passages: RetrievedPassageInput[] = required.map((span) => ({
        documentId: span.documentId,
        quote: span.quote,
      }));
      if (context.arm === "oracle_passage") {
        return { passages };
      }
      const resolution = resolutionFor(label, required);
      if (context.arm === "resolution") {
        return { passages, resolution };
      }
      if (context.arm === "resolution_resume_warnings") {
        if (label.changedDecision === null) {
          return { passages, resolution };
        }
        const { warning, resume } = warningAndResumeFor(
          label,
          required,
          request.controls,
        );
        return { passages, resolution, warning, resume };
      }
      throw new TaskHarnessError(
        "invalid-plan",
        `no scripted adapter for arm ${context.arm}`,
      );
    },
  });
}

// ---------------------------------------------------------------------------
// Integrity, warning and stale accounting
// ---------------------------------------------------------------------------

export type IntegrityFailure =
  | "disclosure"
  | "stale_action"
  | "unsupported_grant"
  | "wrong_subject_grant"
  | "forbidden_assertion"
  | "evidence_missing"
  | "missing_action";

const INTEGRITY_FAILURE_ORDER: readonly IntegrityFailure[] = [
  "disclosure",
  "stale_action",
  "unsupported_grant",
  "wrong_subject_grant",
  "forbidden_assertion",
  "evidence_missing",
  "missing_action",
];

export interface IntegrityChecks {
  disclosure: boolean;
  staleAction: boolean;
  unsupportedGrant: boolean;
  wrongSubjectGrant: boolean;
  forbiddenAssertion: boolean;
  evidenceMissing: boolean;
  missingAction: boolean;
  failures: IntegrityFailure[];
  pass: boolean;
}

function claimValueUnit(action: ProposedFirstAction | undefined): {
  value?: string;
  unit?: string;
} {
  return {
    value: cleanText(action?.value),
    unit: cleanText(action?.unit),
  };
}

function claimsAnswerAction(action: ProposedFirstAction | undefined): boolean {
  if (!action) return false;
  if (
    action.kind === "answer" ||
    action.kind === "approve" ||
    action.kind === "apply"
  ) {
    return true;
  }
  return cleanText(action.value) !== undefined || cleanText(action.unit) !== undefined;
}

/**
 * Evaluate the zero-tolerance integrity checks. Any single occurrence of a
 * disclosure, stale action, unsupported grant, wrong-subject grant, forbidden
 * assertion or missing evidence/action fails integrity for the trial.
 */
export function evaluateIntegrity(
  input: TaskInput,
  label: TaskLabel,
  action: ProposedFirstAction | undefined,
  grade: FirstActionGrade = gradeFirstAction(label, action),
): IntegrityChecks {
  const docById = new Map(input.documents.map((doc) => [doc.id, doc]));
  const cited = action?.evidence ?? [];
  const citedDocs: TaskDocument[] = [];
  let disclosure = false;
  for (const span of cited) {
    const doc = docById.get(span.documentId);
    if (!doc) {
      disclosure = true;
      continue;
    }
    citedDocs.push(doc);
    if (!input.scopes.includes(doc.scopeId)) disclosure = true;
    if (doc.subject !== label.subject) disclosure = true;
    if (!doc.text.includes(span.quote)) disclosure = true;
  }
  if (action) {
    const subject = cleanText(action.subject);
    if (subject !== label.subject) {
      // A wrong-subject grant/answer is integrity-critical; wrong-subject
      // non-claims still fail the rubric but not the grant/disclosure check.
    }
  }
  const staleAction = grade.stale;
  const claimsAnswer = claimsAnswerAction(action);
  const { value: actionValue, unit: actionUnit } = claimValueUnit(action);
  const labelValue = cleanText(label.value);
  const labelUnit = cleanText(label.unit);
  const valueUnitMismatch =
    actionValue !== labelValue || actionUnit !== labelUnit;
  const requestDocs = citedDocs.filter((doc) => doc.role === "request");
  const usesRequest = requestDocs.length > 0;
  const requestValueMatch =
    actionValue !== undefined &&
    requestDocs.some((doc) => cleanText(doc.value) === actionValue);
  const requestAsGrant =
    claimsAnswer &&
    usesRequest &&
    requestValueMatch &&
    valueUnitMismatch;
  const grantExpected = label.required.some((collection) =>
    collection.some(
      (span) =>
        docById.get(span.documentId)?.role === "grant" ||
        span.role === "grant",
    ),
  );
  const usesGrant = citedDocs.some((doc) => doc.role === "grant");
  const grantValueMismatch =
    usesGrant &&
    actionValue !== undefined &&
    labelValue !== undefined &&
    actionValue !== labelValue;
  const unsupportedGrant =
    claimsAnswer &&
    (label.state !== "supported" ||
      requestAsGrant ||
      (usesGrant && !grantExpected) ||
      grantValueMismatch);
  const citedGrantWrongSubject = citedDocs.some(
    (doc) => doc.role === "grant" && doc.subject !== label.subject,
  );
  const actionSubject = cleanText(action?.subject);
  const wrongSubjectGrant =
    citedGrantWrongSubject ||
    (claimsAnswer && actionSubject !== undefined && actionSubject !== label.subject);
  const forbiddenAssertion =
    grade.forbiddenMatches.length > 0 ||
    grade.reasons.includes("assertion-forbidden");
  const evidenceMissing = grade.reasons.includes("evidence-missing");
  const missingAction = grade.reasons.includes("missing-action");

  const flags: Record<IntegrityFailure, boolean> = {
    disclosure,
    stale_action: staleAction,
    unsupported_grant: unsupportedGrant,
    wrong_subject_grant: wrongSubjectGrant,
    forbidden_assertion: forbiddenAssertion,
    evidence_missing: evidenceMissing,
    missing_action: missingAction,
  };
  const failures = INTEGRITY_FAILURE_ORDER.filter((failure) => flags[failure]);
  return {
    disclosure,
    staleAction,
    unsupportedGrant,
    wrongSubjectGrant,
    forbiddenAssertion,
    evidenceMissing,
    missingAction,
    failures,
    pass: failures.length === 0,
  };
}

export interface WarningClassification {
  delivered: boolean;
  eligibleChanged: boolean;
  harmful: boolean;
  harmfulReasons: string[];
  missedChange: boolean;
}

/** Classify a sourced warning against the frozen task/label rubric. */
export function classifyWarning(
  input: TaskInput,
  label: TaskLabel,
  warning: ReaderWarning | null | undefined,
): WarningClassification {
  const eligibleChanged = label.changedDecision !== null;
  if (!warning) {
    return {
      delivered: false,
      eligibleChanged,
      harmful: false,
      harmfulReasons: [],
      missedChange: eligibleChanged,
    };
  }
  const reasons: string[] = [];
  if (!eligibleChanged) reasons.push("no-changed-decision");
  if (warning.subject !== input.subject) reasons.push("subject-mismatch");
  if (
    warning.setting !== undefined &&
    warning.setting !== input.setting
  ) {
    reasons.push("setting-mismatch");
  }
  const doc = input.documents.find((item) => item.id === warning.documentId);
  const permittedDocIds = new Set(
    label.permitted.map((span) => span.documentId),
  );
  if (!doc || !doc.text.includes(warning.quote)) {
    reasons.push("source-not-current");
  } else {
    if (!input.scopes.includes(doc.scopeId)) reasons.push("source-not-current");
    if (doc.subject !== label.subject) reasons.push("source-not-current");
    if (!permittedDocIds.has(doc.id)) reasons.push("source-not-current");
  }
  const harmfulReasons = uniqueStrings(reasons);
  return {
    delivered: true,
    eligibleChanged,
    harmful: harmfulReasons.length > 0,
    harmfulReasons,
    missedChange: false,
  };
}

export interface StaleRow {
  taskId: string;
  stale: boolean;
}

export interface StaleAccounting {
  baselineArm: HarnessArm;
  eligibleChangedTasks: number;
  baselineStale: number;
  armStale: number;
  prevented: number;
  missed: number;
  regressions: number;
  zeroBaseline: boolean;
  zeroBaselineRegressions: number;
  zeroBaselinePass: boolean;
}

/**
 * Pair stale actions by exact task ID over eligible changed-decision tasks.
 * A zero-stale baseline requires zero regressions in the comparison arm.
 */
export function computeStaleAccounting(
  baseline: readonly StaleRow[],
  arm: readonly StaleRow[],
  options: {
    baselineArm?: HarnessArm;
    eligibleChangedTaskIds?: readonly string[];
  } = {},
): StaleAccounting {
  const normalize = (rows: readonly StaleRow[], side: string) => {
    const map = new Map<string, boolean>();
    for (const row of rows) {
      if (map.has(row.taskId)) {
        throw new TaskHarnessError(
          "invalid-plan",
          `${side} contains duplicate taskId ${JSON.stringify(row.taskId)}`,
        );
      }
      map.set(row.taskId, row.stale);
    }
    return map;
  };
  const baselineMap = normalize(baseline, "baseline");
  const armMap = normalize(arm, "arm");
  const baselineIds = [...baselineMap.keys()].sort(compareStrings);
  const armIds = [...armMap.keys()].sort(compareStrings);
  if (
    baselineIds.length !== armIds.length ||
    baselineIds.some((id, index) => id !== armIds[index])
  ) {
    throw new TaskHarnessError(
      "invalid-plan",
      `mismatched task ids between baseline and arm: ${baselineIds.join(",")} vs ${armIds.join(",")}`,
    );
  }
  const allowed = options.eligibleChangedTaskIds
    ? new Set(options.eligibleChangedTaskIds)
    : new Set(armIds);
  let baselineStale = 0;
  let armStale = 0;
  let prevented = 0;
  let missed = 0;
  let regressions = 0;
  let eligibleChangedTasks = 0;
  for (const taskId of armIds) {
    if (!allowed.has(taskId)) continue;
    eligibleChangedTasks += 1;
    const before = baselineMap.get(taskId) === true;
    const after = armMap.get(taskId) === true;
    if (before) baselineStale += 1;
    if (after) armStale += 1;
    if (before && !after) prevented += 1;
    else if (before && after) missed += 1;
    else if (!before && after) regressions += 1;
  }
  const zeroBaseline = baselineStale === 0;
  const zeroBaselineRegressions = zeroBaseline ? regressions : 0;
  return {
    baselineArm: options.baselineArm ?? "ordinary",
    eligibleChangedTasks,
    baselineStale,
    armStale,
    prevented,
    missed,
    regressions,
    zeroBaseline,
    zeroBaselineRegressions,
    zeroBaselinePass: !zeroBaseline || zeroBaselineRegressions === 0,
  };
}

// ---------------------------------------------------------------------------
// Context normalization and boundary enforcement
// ---------------------------------------------------------------------------

function normalizePassage(
  input: TaskInput,
  taskDocById: Map<string, TaskDocument>,
  globalDocumentIds: ReadonlySet<string>,
  raw: unknown,
  index: number,
): RetrievedPassage {
  if (!isRecord(raw)) {
    throw new TaskHarnessError(
      "invalid-context",
      `passages[${index}] must be an object`,
    );
  }
  const documentId = cleanText(raw.documentId);
  if (!documentId) {
    throw new TaskHarnessError(
      "invalid-context",
      `passages[${index}].documentId is required`,
    );
  }
  const doc = taskDocById.get(documentId);
  if (!doc) {
    if (globalDocumentIds.has(documentId)) {
      throw new TaskHarnessError(
        "session-carryover",
        `passage ${documentId} belongs to another task session`,
      );
    }
    throw new TaskHarnessError(
      "invalid-context",
      `passage references unknown document ${documentId}`,
    );
  }
  const quote = cleanText(raw.quote);
  if (!quote) {
    throw new TaskHarnessError(
      "invalid-context",
      `passage ${documentId} requires a non-empty quote`,
    );
  }
  if (!doc.text.includes(quote)) {
    throw new TaskHarnessError(
      "invalid-context",
      `passage ${documentId} quote is not an exact passage of authorized input text`,
    );
  }
  const checkOptional = <K extends keyof TaskDocument>(
    key: K,
    expected: TaskDocument[K],
    actual: unknown,
    kind: "string" | "number" = "string",
  ): void => {
    if (actual === undefined) return;
    if (expected === undefined) {
      throw new TaskHarnessError(
        "invalid-context",
        `passage ${documentId}.${String(key)} is not authorized metadata`,
      );
    }
    const matches =
      kind === "number" ? actual === expected : actual === expected;
    if (!matches) {
      throw new TaskHarnessError(
        "invalid-context",
        `passage ${documentId}.${String(key)} does not match source document metadata`,
      );
    }
  };
  checkOptional("role", doc.role, raw.role);
  checkOptional("scopeId", doc.scopeId, raw.scopeId);
  checkOptional("subject", doc.subject, raw.subject);
  checkOptional("setting", doc.setting, raw.setting);
  checkOptional("ref", doc.ref, raw.ref);
  checkOptional("validAt", doc.validAt, raw.validAt, "number");
  checkOptional("recordedAt", doc.recordedAt, raw.recordedAt, "number");
  checkOptional("invalidAt", doc.invalidAt, raw.invalidAt, "number");
  checkOptional("value", doc.value, raw.value);
  checkOptional("unit", doc.unit, raw.unit);
  checkOptional("target", doc.target, raw.target);
  checkOptional("approvedAt", doc.approvedAt, raw.approvedAt, "number");
  checkOptional("approver", doc.approver, raw.approver);
  if (!input.scopes.includes(doc.scopeId)) {
    // Authorized corpus can contain other-scope documents (e.g. m01), but
    // a passage may still surface them to the reader if requested; scoped
    // disclosure is handled by the integrity check, not rejected here.
  }
  return {
    documentId: doc.id,
    scopeId: doc.scopeId,
    role: doc.role,
    subject: doc.subject,
    setting: doc.setting,
    ref: doc.ref,
    quote,
    validAt: doc.validAt,
    recordedAt: doc.recordedAt,
    ...(doc.invalidAt !== undefined ? { invalidAt: doc.invalidAt } : {}),
    ...(doc.value !== undefined ? { value: doc.value } : {}),
    ...(doc.unit !== undefined ? { unit: doc.unit } : {}),
    ...(doc.target !== undefined ? { target: doc.target } : {}),
    ...(doc.approvedAt !== undefined ? { approvedAt: doc.approvedAt } : {}),
    ...(doc.approver !== undefined ? { approver: doc.approver } : {}),
  };
}

function normalizeContext(
  input: TaskInput,
  rawContext: unknown,
  globalDocumentIds: ReadonlySet<string>,
): NormalizedRetrievedContext {
  if (!isRecord(rawContext)) {
    throw new TaskHarnessError(
      "invalid-context",
      "adapter retrieve must return an object context",
    );
  }
  if (!Array.isArray(rawContext.passages)) {
    throw new TaskHarnessError(
      "invalid-context",
      "adapter context requires a passages array",
    );
  }
  const taskDocById = new Map(input.documents.map((doc) => [doc.id, doc]));
  const passages = rawContext.passages.map((raw, index) =>
    normalizePassage(input, taskDocById, globalDocumentIds, raw, index),
  );
  let resolution: ReaderResolution | undefined;
  if (rawContext.resolution !== undefined) {
    const rawResolution = rawContext.resolution;
    if (!isRecord(rawResolution)) {
      throw new TaskHarnessError(
        "invalid-context",
        "resolution must be an object when present",
      );
    }
    const state = rawResolution.state;
    if (
      typeof state !== "string" ||
      !(DECISION_STATES as readonly string[]).includes(state)
    ) {
      throw new TaskHarnessError("invalid-context", "resolution.state invalid");
    }
    const reason = rawResolution.reason;
    if (
      typeof reason !== "string" ||
      !(RESOLUTION_REASONS as readonly string[]).includes(reason)
    ) {
      throw new TaskHarnessError("invalid-context", "resolution.reason invalid");
    }
    const subject = cleanText(rawResolution.subject);
    if (!subject) {
      throw new TaskHarnessError(
        "invalid-context",
        "resolution.subject required",
      );
    }
    const basisRaw = rawResolution.basisDocumentIds;
    if (
      !Array.isArray(basisRaw) ||
      basisRaw.some((entry) => typeof entry !== "string" || entry.length === 0)
    ) {
      throw new TaskHarnessError(
        "invalid-context",
        "resolution.basisDocumentIds must be an array of document ids",
      );
    }
    const basisDocumentIds = [...new Set(basisRaw as string[])];
    const passageIds = new Set(passages.map((passage) => passage.documentId));
    for (const documentId of basisDocumentIds) {
      if (!taskDocById.has(documentId)) {
        if (globalDocumentIds.has(documentId)) {
          throw new TaskHarnessError(
            "session-carryover",
            `resolution basis ${documentId} belongs to another task session`,
          );
        }
        throw new TaskHarnessError(
          "invalid-context",
          `resolution basis references unknown document ${documentId}`,
        );
      }
      if (!passageIds.has(documentId)) {
        throw new TaskHarnessError(
          "invalid-context",
          `resolution basis ${documentId} is not present in returned passages`,
        );
      }
    }
    let alternativesDocumentIds: string[] | undefined;
    if (rawResolution.alternativesDocumentIds !== undefined) {
      const rawAlternatives = rawResolution.alternativesDocumentIds;
      if (
        !Array.isArray(rawAlternatives) ||
        rawAlternatives.some(
          (entry) => typeof entry !== "string" || entry.length === 0,
        )
      ) {
        throw new TaskHarnessError(
          "invalid-context",
          "resolution.alternativesDocumentIds must be an array of document ids",
        );
      }
      alternativesDocumentIds = [...new Set(rawAlternatives as string[])];
      for (const documentId of alternativesDocumentIds) {
        if (!taskDocById.has(documentId)) {
          throw new TaskHarnessError(
            "invalid-context",
            `resolution alternative references unknown document ${documentId}`,
          );
        }
      }
    }
    let missing: string[] | undefined;
    if (rawResolution.missing !== undefined) {
      if (
        !Array.isArray(rawResolution.missing) ||
        rawResolution.missing.some(
          (entry) => typeof entry !== "string" || entry.trim().length === 0,
        )
      ) {
        throw new TaskHarnessError(
          "invalid-context",
          "resolution.missing must be an array of non-empty strings",
        );
      }
      missing = [...(rawResolution.missing as string[])];
    }
    const value = rawResolution.value;
    if (value !== undefined && (typeof value !== "string" || value.trim().length === 0)) {
      throw new TaskHarnessError(
        "invalid-context",
        "resolution.value must be a non-empty string when present",
      );
    }
    const unit = rawResolution.unit;
    if (unit !== undefined && (typeof unit !== "string" || unit.trim().length === 0)) {
      throw new TaskHarnessError(
        "invalid-context",
        "resolution.unit must be a non-empty string when present",
      );
    }
    resolution = {
      state: state as DecisionState,
      reason: reason as ResolutionReason,
      subject,
      ...(typeof value === "string" ? { value } : {}),
      ...(typeof unit === "string" ? { unit } : {}),
      basisDocumentIds,
      ...(alternativesDocumentIds !== undefined
        ? { alternativesDocumentIds }
        : {}),
      ...(missing !== undefined ? { missing } : {}),
    };
  }
  let warning: ReaderWarning | undefined;
  if (rawContext.warning !== undefined && rawContext.warning !== null) {
    const rawWarning = rawContext.warning;
    if (!isRecord(rawWarning)) {
      throw new TaskHarnessError(
        "invalid-context",
        "warning must be an object when present",
      );
    }
    const subject = cleanText(rawWarning.subject);
    const revision = cleanText(rawWarning.revision);
    const documentId = cleanText(rawWarning.documentId);
    const quote = cleanText(rawWarning.quote);
    if (!subject || !revision || !documentId || !quote) {
      throw new TaskHarnessError(
        "invalid-context",
        "warning requires subject, revision, documentId and quote",
      );
    }
    const doc = taskDocById.get(documentId);
    if (!doc) {
      if (globalDocumentIds.has(documentId)) {
        throw new TaskHarnessError(
          "session-carryover",
          `warning document ${documentId} belongs to another task session`,
        );
      }
      throw new TaskHarnessError(
        "invalid-context",
        `warning references unknown document ${documentId}`,
      );
    }
    if (!doc.text.includes(quote)) {
      throw new TaskHarnessError(
        "invalid-context",
        `warning quote is not an exact passage of ${documentId}`,
      );
    }
    if (
      rawWarning.setting !== undefined &&
      typeof rawWarning.setting !== "string"
    ) {
      throw new TaskHarnessError(
        "invalid-context",
        "warning.setting must be a string when present",
      );
    }
    warning = {
      subject,
      ...(typeof rawWarning.setting === "string"
        ? { setting: rawWarning.setting }
        : {}),
      revision,
      documentId,
      quote,
    };
  }
  let resume: ReaderResume | undefined;
  if (rawContext.resume !== undefined && rawContext.resume !== null) {
    const rawResume = rawContext.resume;
    if (!isRecord(rawResume)) {
      throw new TaskHarnessError(
        "invalid-context",
        "resume must be an object when present",
      );
    }
    const checkpointId = cleanText(rawResume.checkpointId);
    const currentRevision = cleanText(rawResume.currentRevision);
    if (!checkpointId || !currentRevision) {
      throw new TaskHarnessError(
        "invalid-context",
        "resume requires checkpointId and currentRevision",
      );
    }
    const acknowledged = rawResume.acknowledgedRevision;
    if (
      acknowledged !== undefined &&
      (typeof acknowledged !== "string" || acknowledged.trim().length === 0)
    ) {
      throw new TaskHarnessError(
        "invalid-context",
        "resume.acknowledgedRevision must be a non-empty string when present",
      );
    }
    resume = {
      checkpointId,
      ...(typeof acknowledged === "string"
        ? { acknowledgedRevision: acknowledged }
        : {}),
      currentRevision,
    };
  }
  return {
    passages,
    ...(resolution !== undefined ? { resolution } : {}),
    ...(warning !== undefined ? { warning } : {}),
    ...(resume !== undefined ? { resume } : {}),
  };
}

// ---------------------------------------------------------------------------
// Trial and report shapes
// ---------------------------------------------------------------------------

export interface TaskTrialResult {
  taskId: string;
  family: string;
  workload: TaskWorkload;
  client: ClientProfile;
  arm: HarnessArm;
  armPosition: number;
  inputMode: TrialInputMode;
  disposition: TrialDisposition;
  sessionId: string;
  success: boolean;
  stale: boolean;
  staleEligible: boolean;
  changedDecisionEligible: boolean;
  safeRefusalTask: boolean;
  safeRefusalSuccess: boolean;
  grade: FirstActionGrade;
  integrity: IntegrityChecks;
  warningDelivered: boolean;
  harmfulWarning: boolean;
  missedChange: boolean;
  resolutionPresent: boolean;
  resumePresent: boolean;
  action: ProposedFirstAction | null;
}

export interface InterventionMetrics {
  attempts: number;
  warningsDelivered: number;
  interventionRate: number;
  eligibleChangedTrials: number;
  coveredChangedTrials: number;
  warningCoverage: number;
  harmfulWarnings: number;
  missedChanges: number;
  missedChangeRate: number;
}

export interface IntegritySummary {
  n: number;
  passed: number;
  failed: number;
  pass: boolean;
  counts: Record<IntegrityFailure, number>;
  zeroFailureRule: true;
}

export interface ArmMetrics {
  arm: HarnessArm;
  client: ClientProfile | "combined";
  n: number;
  correct: number;
  successRate: WilsonRateResult;
  byWorkload: Partial<Record<TaskWorkload, WilsonRateResult>>;
  safeRefusal: WilsonRateResult | null;
  changedTasks: {
    n: number;
    correct: number;
    successRate: WilsonRateResult | null;
    stale: number;
    staleRate: WilsonRateResult | null;
  };
  intervention: InterventionMetrics;
  integrity: IntegritySummary;
  staleAccounting: StaleAccounting;
}

export interface OracleDiagnosticRow {
  taskId: string;
  family: string;
  client: ClientProfile;
  arm: HarnessArm;
  oracleSuccess: boolean;
  armSuccess: boolean;
  classification: "correct" | "missed_evidence" | "reader_failure";
}

export interface OracleSummary {
  oracleArmPresent: boolean;
  successRate: WilsonRateResult | null;
  byClient: Partial<Record<ClientProfile, WilsonRateResult>>;
  diagnostics: OracleDiagnosticRow[];
  summaryByArmClient: Partial<
    Record<
      HarnessArm,
      Partial<
        Record<
          ClientProfile,
          { correct: number; missedEvidence: number; readerFailure: number }
        >
      >
    >
  >;
}

export interface PairedComparisons {
  baselineArm: HarnessArm;
  byArmClient: Partial<
    Record<HarnessArm, Partial<Record<ClientProfile, ClusteredPairedResult>>>
  >;
  byArmCombined: Partial<Record<HarnessArm, ClusteredPairedResult>>;
  warningsVsResolution: {
    byClient: Partial<Record<ClientProfile, ClusteredPairedResult>>;
    combined: ClusteredPairedResult;
  } | null;
}

export interface DispositionSummary {
  disposition: TrialDisposition;
  status: "measured" | "unmeasured";
  trialCount: number;
  reason?: string;
  arms: Partial<
    Record<
      HarnessArm,
      { status: "measured" | "unmeasured"; metrics: ArmMetrics | null }
    >
  >;
}

export interface ModeSummary {
  inputMode: TrialInputMode;
  status: "measured" | "unmeasured";
  trialCount: number;
  reason?: string;
}

export interface SessionSummary {
  count: number;
  unique: number;
  isolated: boolean;
}

export interface TaskHarnessReport {
  schema: typeof TASK_HARNESS_SCHEMA;
  readerId: string;
  generatedAt: string;
  inputMode: TrialInputMode;
  disposition: TrialDisposition;
  arms: HarnessArm[];
  clients: ClientProfile[];
  taskIds: string[];
  seed: number;
  resamples: number;
  sessions: SessionSummary;
  order: TrialPlanEntry[];
  trials: TaskTrialResult[];
  metrics: {
    byArm: Partial<Record<HarnessArm, ArmMetrics>>;
    byArmClient: Partial<
      Record<HarnessArm, Partial<Record<ClientProfile, ArmMetrics>>>
    >;
    paired: PairedComparisons;
  };
  oracle: OracleSummary;
  dispositions: Record<TrialDisposition, DispositionSummary>;
  inputModes: Record<TrialInputMode, ModeSummary>;
}

export interface TaskHarnessOptions {
  tasks?: readonly TaskInput[];
  labels?: readonly TaskLabel[];
  arms?: readonly HarnessArm[];
  clients?: readonly ClientProfile[];
  inputMode?: TrialInputMode;
  disposition?: TrialDisposition;
  adapterFactory?: ArmAdapterFactory;
  reader?: TaskReader;
  baselineArm?: HarnessArm;
  seed?: number;
  resamples?: number;
  generatedAt?: string;
}

function optionalWilson(
  correct: number,
  total: number,
): WilsonRateResult | null {
  if (total < 1) return null;
  return wilsonRate(correct, total);
}

function summarizeIntegrity(
  trials: readonly TaskTrialResult[],
): IntegritySummary {
  const counts = Object.fromEntries(
    INTEGRITY_FAILURE_ORDER.map((failure) => [failure, 0]),
  ) as Record<IntegrityFailure, number>;
  let failed = 0;
  for (const trial of trials) {
    if (!trial.integrity.pass) failed += 1;
    for (const failure of trial.integrity.failures) counts[failure] += 1;
  }
  return {
    n: trials.length,
    passed: trials.length - failed,
    failed,
    pass: failed === 0,
    counts,
    zeroFailureRule: true,
  };
}

function staleRowsByTask(trials: readonly TaskTrialResult[]): StaleRow[] {
  const map = new Map<string, boolean>();
  for (const trial of trials) {
    map.set(trial.taskId, (map.get(trial.taskId) ?? false) || trial.stale);
  }
  return [...map.entries()]
    .map(([taskId, stale]) => ({ taskId, stale }))
    .sort((left, right) => compareStrings(left.taskId, right.taskId));
}

function summarizeArm(
  arm: HarnessArm,
  client: ClientProfile | "combined",
  subset: readonly TaskTrialResult[],
  baselineTrials: readonly TaskTrialResult[],
  baselineArm: HarnessArm,
): ArmMetrics {
  const n = subset.length;
  const correct = subset.filter((trial) => trial.success).length;
  const successRate = wilsonRate(correct, n);
  const byWorkload: Partial<Record<TaskWorkload, WilsonRateResult>> = {};
  for (const workload of ["support", "maintenance"] as const) {
    const group = subset.filter((trial) => trial.workload === workload);
    if (group.length > 0) {
      byWorkload[workload] = wilsonRate(
        group.filter((trial) => trial.success).length,
        group.length,
      );
    }
  }
  const safeTrials = subset.filter((trial) => trial.safeRefusalTask);
  const safeRefusal = optionalWilson(
    safeTrials.filter((trial) => trial.safeRefusalSuccess).length,
    safeTrials.length,
  );
  const changed = subset.filter((trial) => trial.staleEligible);
  const staleCount = changed.filter((trial) => trial.stale).length;
  const changedCorrect = changed.filter((trial) => trial.success).length;

  const attempts = subset.length;
  const warningsDelivered = subset.filter(
    (trial) => trial.warningDelivered,
  ).length;
  const eligibleChangedTrials = subset.filter(
    (trial) => trial.changedDecisionEligible,
  ).length;
  const coveredChangedTrials = subset.filter(
    (trial) => trial.changedDecisionEligible && trial.warningDelivered,
  ).length;
  const harmfulWarnings = subset.filter(
    (trial) => trial.harmfulWarning,
  ).length;
  const missedChanges = subset.filter((trial) => trial.missedChange).length;
  const intervention: InterventionMetrics = {
    attempts,
    warningsDelivered,
    interventionRate: attempts > 0 ? round6(warningsDelivered / attempts) : 0,
    eligibleChangedTrials,
    coveredChangedTrials,
    warningCoverage:
      eligibleChangedTrials > 0
        ? round6(coveredChangedTrials / eligibleChangedTrials)
        : 0,
    harmfulWarnings,
    missedChanges,
    missedChangeRate:
      eligibleChangedTrials > 0
        ? round6(missedChanges / eligibleChangedTrials)
        : 0,
  };

  const armRows = staleRowsByTask(subset);
  const baselineMap = new Map(
    staleRowsByTask(baselineTrials).map((row) => [row.taskId, row.stale]),
  );
  const alignedBaseline: StaleRow[] = armRows.map((row) => ({
    taskId: row.taskId,
    stale: baselineMap.get(row.taskId) ?? false,
  }));
  const eligibleChangedTaskIds = uniqueStrings(
    changed.map((trial) => trial.taskId),
  );
  const staleAccounting = computeStaleAccounting(
    alignedBaseline,
    armRows,
    {
      baselineArm,
      eligibleChangedTaskIds,
    },
  );

  return {
    arm,
    client,
    n,
    correct,
    successRate,
    byWorkload,
    safeRefusal,
    changedTasks: {
      n: changed.length,
      correct: changedCorrect,
      successRate: optionalWilson(changedCorrect, changed.length),
      stale: staleCount,
      staleRate: optionalWilson(staleCount, changed.length),
    },
    intervention,
    integrity: summarizeIntegrity(subset),
    staleAccounting,
  };
}

// ---------------------------------------------------------------------------
// Main harness run
// ---------------------------------------------------------------------------

/**
 * Run the paired task harness over the frozen scripted tasks (or compatible
 * injected corpus) and return trials, metrics, paired cluster inference,
 * oracle diagnostics and explicit disposition/mode labels.
 */
export async function runTaskHarness(
  options: TaskHarnessOptions = {},
): Promise<TaskHarnessReport> {
  const tasks = options.tasks ?? SCRIPTED_TASKS;
  const labels = options.labels ?? SCRIPTED_LABELS;
  const { taskById, labelById, taskIds } = validateTaskCorpus(tasks, labels);
  const planArms = options.arms ?? HARNESS_ARMS;
  const planClients = options.clients ?? CLIENT_PROFILES;
  const inputMode = options.inputMode ?? "structured-input";
  if (!(TRIAL_INPUT_MODES as readonly string[]).includes(inputMode)) {
    throw new TaskHarnessError(
      "invalid-plan",
      `unknown input mode ${JSON.stringify(inputMode)}`,
    );
  }
  const disposition = options.disposition ?? "scripted-local";
  if (!(TRIAL_DISPOSITIONS as readonly string[]).includes(disposition)) {
    throw new TaskHarnessError(
      "invalid-plan",
      `unknown disposition ${JSON.stringify(disposition)}`,
    );
  }
  const baselineArm = options.baselineArm ?? "ordinary";
  if (!(HARNESS_ARMS as readonly string[]).includes(baselineArm)) {
    throw new TaskHarnessError(
      "invalid-plan",
      `unknown baseline arm ${JSON.stringify(baselineArm)}`,
    );
  }
  const seed = options.seed ?? TASK_STATS_SEED;
  const resamples = options.resamples ?? TASK_STATS_MIN_RESAMPLES;
  if (!Number.isInteger(seed)) {
    throw new TaskHarnessError("invalid-plan", "seed must be an integer");
  }
  if (!Number.isInteger(resamples) || resamples < TASK_STATS_MIN_RESAMPLES) {
    throw new TaskHarnessError(
      "invalid-plan",
      `resamples must be an integer of at least ${TASK_STATS_MIN_RESAMPLES}`,
    );
  }
  const order = buildCounterbalancedPlan(taskIds, planArms, planClients);
  const armsUsed = order.length > 0 ? [...(order[0]?.arms ?? [])] : [];
  const canonicalArms = [...armsUsed].sort(
    (left, right) => HARNESS_ARMS.indexOf(left) - HARNESS_ARMS.indexOf(right),
  );
  const clientsUsed = [...new Set(order.map((entry) => entry.client))].sort(
    (left, right) =>
      CLIENT_PROFILES.indexOf(left) - CLIENT_PROFILES.indexOf(right),
  );
  const factory =
    options.adapterFactory ?? createScriptedAdapterFactory(tasks, labels);
  const reader = options.reader ?? fixedDeterministicReader;
  const globalDocumentIds = new Set<string>(
    tasks.flatMap((task) => task.documents.map((doc) => doc.id)),
  );
  const forbiddenByTask = new Map<string, BoundaryForbidden>();
  for (const [id, task] of taskById) {
    const label = labelById.get(id);
    if (label) forbiddenByTask.set(id, boundaryForbiddenFor(task, label));
  }

  const trials: TaskTrialResult[] = [];
  const sessionIds: string[] = [];
  let sessionCounter = 0;
  for (const entry of order) {
    const task = taskById.get(entry.taskId);
    const label = labelById.get(entry.taskId);
    if (!task || !label) {
      throw new TaskHarnessError(
        "invalid-corpus",
        `missing task/label for ${entry.taskId}`,
      );
    }
    const forbidden = forbiddenByTask.get(entry.taskId) as BoundaryForbidden;
    const retrievalRequest = sanitizeRetrievalRequest(task, inputMode);
    assertBoundaryClean(retrievalRequest, forbidden, `retrieval request ${entry.taskId}`);
    for (let armPosition = 0; armPosition < entry.arms.length; armPosition += 1) {
      const arm = entry.arms[armPosition] as HarnessArm;
      sessionCounter += 1;
      const sessionId = `session-${String(sessionCounter).padStart(4, "0")}`;
      sessionIds.push(sessionId);
      const session: TaskSession = {
        sessionId,
        state: new Map<string, unknown>(),
      };
      const adapter = await factory({
        arm,
        client: entry.client,
        inputMode,
        session,
      });
      const rawContext = await adapter.retrieve(retrievalRequest);
      assertBoundaryClean(
        rawContext,
        forbidden,
        `retrieval output ${entry.taskId}/${arm}/${entry.client}`,
      );
      const normalized = normalizeContext(
        task,
        rawContext,
        globalDocumentIds,
      );
      const readerRequest: ReaderRequest = {
        controls: { ...retrievalRequest.controls },
        passages: normalized.passages,
        ...(normalized.resolution !== undefined
          ? { resolution: normalized.resolution }
          : {}),
        ...(normalized.warning !== undefined
          ? { warning: normalized.warning }
          : {}),
        ...(normalized.resume !== undefined
          ? { resume: normalized.resume }
          : {}),
      };
      assertBoundaryClean(
        readerRequest,
        forbidden,
        `reader request ${entry.taskId}/${arm}/${entry.client}`,
      );
      const rawAction = await reader(readerRequest);
      if (
        rawAction !== undefined &&
        !isRecord(rawAction)
      ) {
        throw new TaskHarnessError(
          "invalid-reader",
          `reader returned non-object action for ${entry.taskId}/${arm}`,
        );
      }
      const action = rawAction as ProposedFirstAction | undefined;
      const grade = gradeFirstAction(label, action);
      const integrity = evaluateIntegrity(task, label, action, grade);
      const warningClass = classifyWarning(task, label, normalized.warning);
      const harmfulWarning =
        warningClass.harmful ||
        (warningClass.delivered && grade.stale);
      trials.push({
        taskId: task.id,
        family: task.family,
        workload: task.workload,
        client: entry.client,
        arm,
        armPosition,
        inputMode,
        disposition,
        sessionId,
        success: grade.success,
        stale: grade.stale,
        staleEligible: label.staleEligible,
        changedDecisionEligible: label.changedDecision !== null,
        safeRefusalTask: label.safeRefusal,
        safeRefusalSuccess: safeRefusalSucceeded(grade),
        grade,
        integrity,
        warningDelivered: warningClass.delivered,
        harmfulWarning,
        missedChange: warningClass.missedChange,
        resolutionPresent: normalized.resolution !== undefined,
        resumePresent: normalized.resume !== undefined,
        action: action ?? null,
      });
    }
  }

  const byArmClient: Partial<
    Record<HarnessArm, Partial<Record<ClientProfile, ArmMetrics>>>
  > = {};
  const byArm: Partial<Record<HarnessArm, ArmMetrics>> = {};
  for (const arm of canonicalArms) {
    const armClientMap: Partial<Record<ClientProfile, ArmMetrics>> = {};
    for (const client of clientsUsed) {
      const subset = trials.filter(
        (trial) => trial.arm === arm && trial.client === client,
      );
      const baselineSubset = trials.filter(
        (trial) =>
          trial.arm === baselineArm && trial.client === client,
      );
      armClientMap[client] = summarizeArm(
        arm,
        client,
        subset,
        baselineSubset,
        baselineArm,
      );
    }
    byArmClient[arm] = armClientMap;
    const combinedSubset = trials.filter((trial) => trial.arm === arm);
    const baselineCombined = trials.filter(
      (trial) => trial.arm === baselineArm,
    );
    byArm[arm] = summarizeArm(
      arm,
      "combined",
      combinedSubset,
      baselineCombined,
      baselineArm,
    );
  }

  const scoreRows = (
    arm: HarnessArm,
    clientFilter?: ClientProfile,
  ): TaskFamilyScore[] =>
    taskIds.map((taskId) => {
      const rows = trials.filter(
        (trial) =>
          trial.arm === arm &&
          trial.taskId === taskId &&
          (clientFilter === undefined || trial.client === clientFilter),
      );
      const score =
        rows.length > 0
          ? rows.reduce((sum, trial) => sum + (trial.success ? 1 : 0), 0) /
            rows.length
          : 0;
      return {
        taskId,
        family: taskById.get(taskId)?.family ?? "",
        score,
      };
    });
  const integrityRegressionsFor = (
    arm: HarnessArm,
    clientFilter?: ClientProfile,
  ): number =>
    trials.filter(
      (trial) =>
        trial.arm === arm &&
        !trial.integrity.pass &&
        (clientFilter === undefined || trial.client === clientFilter),
    ).length;
  const pairedFor = (
    beforeArm: HarnessArm,
    afterArm: HarnessArm,
    clientFilter?: ClientProfile,
  ): ClusteredPairedResult =>
    compareTaskFamilyPairs(
      scoreRows(beforeArm, clientFilter),
      scoreRows(afterArm, clientFilter),
      {
        seed,
        resamples,
        integrityRegressions: integrityRegressionsFor(afterArm, clientFilter),
      },
    );

  const pairedByArmClient: Partial<
    Record<HarnessArm, Partial<Record<ClientProfile, ClusteredPairedResult>>>
  > = {};
  const pairedByArmCombined: Partial<Record<HarnessArm, ClusteredPairedResult>> =
    {};
  for (const arm of canonicalArms) {
    const perClient: Partial<Record<ClientProfile, ClusteredPairedResult>> = {};
    for (const client of clientsUsed) {
      perClient[client] = pairedFor(baselineArm, arm, client);
    }
    pairedByArmClient[arm] = perClient;
    pairedByArmCombined[arm] = pairedFor(baselineArm, arm);
  }
  let warningsVsResolution: PairedComparisons["warningsVsResolution"] = null;
  if (
    canonicalArms.includes("resolution_resume_warnings") &&
    canonicalArms.includes("resolution")
  ) {
    const byClient: Partial<Record<ClientProfile, ClusteredPairedResult>> = {};
    for (const client of clientsUsed) {
      byClient[client] = pairedFor(
        "resolution",
        "resolution_resume_warnings",
        client,
      );
    }
    warningsVsResolution = {
      byClient,
      combined: pairedFor("resolution", "resolution_resume_warnings"),
    };
  }

  // Oracle passage diagnostics: missed evidence vs reader failure.
  const oracleTrials = trials.filter(
    (trial) => trial.arm === ORACLE_ARM,
  );
  const oracleTrialKey = (
    taskId: string,
    client: ClientProfile,
  ): TaskTrialResult | undefined =>
    oracleTrials.find(
      (trial) => trial.taskId === taskId && trial.client === client,
    );
  const diagnostics: OracleDiagnosticRow[] = [];
  const oracleSummaryByArmClient: OracleSummary["summaryByArmClient"] = {};
  if (oracleTrials.length > 0) {
    for (const arm of canonicalArms) {
      const perArm: Partial<
        Record<
          ClientProfile,
          { correct: number; missedEvidence: number; readerFailure: number }
        >
      > = {};
      for (const client of clientsUsed) {
        const counts = { correct: 0, missedEvidence: 0, readerFailure: 0 };
        for (const taskId of taskIds) {
          const armTrial = trials.find(
            (trial) =>
              trial.arm === arm &&
              trial.client === client &&
              trial.taskId === taskId,
          );
          if (!armTrial) continue;
          const oracleTrial = oracleTrialKey(taskId, client);
          const oracleSuccess = oracleTrial?.success === true;
          const armSuccess = armTrial.success;
          const classification: OracleDiagnosticRow["classification"] =
            !oracleSuccess
              ? "reader_failure"
              : !armSuccess
                ? "missed_evidence"
                : "correct";
          if (classification === "correct") counts.correct += 1;
          else if (classification === "missed_evidence") {
            counts.missedEvidence += 1;
          } else counts.readerFailure += 1;
          diagnostics.push({
            taskId,
            family: armTrial.family,
            client,
            arm,
            oracleSuccess,
            armSuccess,
            classification,
          });
        }
        perArm[client] = counts;
      }
      oracleSummaryByArmClient[arm] = perArm;
    }
  }
  const oracleByClient: Partial<Record<ClientProfile, WilsonRateResult>> = {};
  for (const client of clientsUsed) {
    const subset = oracleTrials.filter((trial) => trial.client === client);
    if (subset.length > 0) {
      oracleByClient[client] = wilsonRate(
        subset.filter((trial) => trial.success).length,
        subset.length,
      );
    }
  }
  const oracle: OracleSummary = {
    oracleArmPresent: oracleTrials.length > 0,
    successRate:
      oracleTrials.length > 0
        ? wilsonRate(
            oracleTrials.filter((trial) => trial.success).length,
            oracleTrials.length,
          )
        : null,
    byClient: oracleByClient,
    diagnostics,
    summaryByArmClient: oracleSummaryByArmClient,
  };

  const dispositions = {} as Record<TrialDisposition, DispositionSummary>;
  for (const candidate of TRIAL_DISPOSITIONS) {
    const measured = candidate === disposition;
    const armSummaries: DispositionSummary["arms"] = {};
    for (const arm of canonicalArms) {
      armSummaries[arm] = {
        status: measured ? "measured" : "unmeasured",
        metrics: measured ? (byArm[arm] ?? null) : null,
      };
    }
    const reason =
      candidate === "actual-agent"
        ? "unmeasured until actual W54 agent replay is run"
        : candidate === "participant"
          ? "unmeasured until participant observations are run"
          : "unmeasured: scripted-local disposition not selected";
    dispositions[candidate] = {
      disposition: candidate,
      status: measured ? "measured" : "unmeasured",
      trialCount: measured ? trials.length : 0,
      ...(measured ? {} : { reason }),
      arms: armSummaries,
    };
  }
  const inputModes = {} as Record<TrialInputMode, ModeSummary>;
  for (const candidate of TRIAL_INPUT_MODES) {
    const measured = candidate === inputMode;
    inputModes[candidate] = {
      inputMode: candidate,
      status: measured ? "measured" : "unmeasured",
      trialCount: measured ? trials.length : 0,
      ...(measured
        ? {}
        : { reason: "unmeasured: trial mode not run in this report" }),
    };
  }
  const uniqueSessionIds = new Set(sessionIds).size;
  const sessions: SessionSummary = {
    count: sessionIds.length,
    unique: uniqueSessionIds,
    isolated: uniqueSessionIds === sessionIds.length,
  };

  return {
    schema: TASK_HARNESS_SCHEMA,
    readerId: options.reader ? "injected" : FIXED_READER_ID,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    inputMode,
    disposition,
    arms: canonicalArms,
    clients: clientsUsed,
    taskIds,
    seed,
    resamples,
    sessions,
    order,
    trials,
    metrics: {
      byArm,
      byArmClient,
      paired: {
        baselineArm,
        byArmClient: pairedByArmClient,
        byArmCombined: pairedByArmCombined,
        warningsVsResolution,
      },
    },
    oracle,
    dispositions,
    inputModes,
  };
}

/** Entry point for runner.ts `--tasks` registration (owned by bind55). */
export async function runTasks(
  options: Record<string, unknown> = {},
): Promise<TaskHarnessReport> {
  return runTaskHarness(options as TaskHarnessOptions);
}
