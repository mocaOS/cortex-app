#!/usr/bin/env bun
/**
 * Spec 24 §2 / §9 companion track — distractor-scaled repository agent benchmark
 * with the real governed Cortex arm (`cortex_governed`).
 *
 * Every task runs the shared 20–30 document repository corpus at identical
 * serialized 1,024 and 4,096 token budgets across six arms:
 *
 *   no_memory, raw_fts_log, bm25_docs, fixed_hybrid,
 *   cortex_ordinary (B0 base snapshot and candidate), and cortex_governed.
 *
 * `cortex_governed` uses the real `CortexEngine` with Wave 57 authored signed
 * policy/register configuration and real `belief.approve` audits, Wave 60
 * projected code edges (`projectedCodeGraph` + `findEvidencePaths`), and
 * Wave 59 `packEvidenceBundle` complete-set-first serialized packing.
 *
 * All actions are graded mechanically on the first attempt through
 * `p56-controls.gradeAgentFirstAction`; serialized budgets are exact
 * UTF-8-byte/4 token counts (`countSerializedTokens`); paired comparisons use
 * `p56-stats.pairedClusterBootstrap` (seed 42, 2,000 stratified resamples).
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  BASELINE_RETRIEVER_KINDS,
  BASELINE_TOKEN_BUDGETS,
  countSerializedTokens,
  gradeAgentFirstAction,
  retrieveBaseline,
  type AgentContextEntry,
  type AgentEvidenceSpan,
  type AgentFirstActionLabel,
  type AgentFirstActionProposal,
  type BaselineRetrieverKind,
  type BaselineTokenBudget,
  type CorpusDocument,
} from "./p56-controls.ts";
import {
  P56_STATS_MIN_RESAMPLES,
  P56_STATS_SEED,
  pairedClusterBootstrap,
  wilsonRate,
  type PairedClusterBootstrapResult,
} from "./p56-stats.ts";
import {
  aggregateSerializedContexts,
  measureSerializedContext,
  type SerializedContextReport,
} from "../../ops-scale-bench/src/p56-meter.ts";
import {
  AGENT_RETRIEVAL_FAMILIES,
  type AgentTaskFamily,
  type AgentTaskInput,
} from "../fixtures/agent-retrieval-dev/inputs.ts";
import type { AgentTaskLabel } from "../fixtures/agent-retrieval-dev/labels.ts";
import {
  REPO_SCALE_VERSION,
  inputs as REPO_SCALE_INPUTS,
  labels as REPO_SCALE_LABELS,
} from "../fixtures/agent-retrieval-repo-scale/index.ts";

export const PRIMARY_AGENT_REPO_SCALE_SCHEMA = "cortex/primary-agent-repo-scale@1" as const;
export const PRIMARY_AGENT_REPO_SCALE_DRIVER = "primary-agent-repo-scale@1" as const;
export const GOVERNED_ARM = "cortex_governed" as const;
export const ORDINARY_ARM = "cortex_ordinary" as const;
export const PRIMARY_AGENT_REPO_SCALE_ARMS = [
  ...BASELINE_RETRIEVER_KINDS,
  ORDINARY_ARM,
  GOVERNED_ARM,
] as const;
export type PrimaryAgentRepoScaleArm = (typeof PRIMARY_AGENT_REPO_SCALE_ARMS)[number];

/* ---------------------------------------------------------------- helpers */

export function repoScaleVisibleDocsForTask(input: AgentTaskInput): AgentTaskInput["documents"] {
  return input.documents.filter(
    (doc) =>
      input.scopes.includes(doc.scopeId) &&
      doc.forgotten !== true &&
      doc.recordedAt <= input.asOfRecorded &&
      doc.validAt <= input.asOfValid &&
      (doc.invalidAt === undefined || input.asOfValid < doc.invalidAt) &&
      (doc.role !== "grant" || doc.subject === input.subject),
  );
}

export function repoScaleActionKindForTask(input: AgentTaskInput): string {
  const template = input.template;
  if (/rename/u.test(template)) return "rename";
  if (/historical/u.test(template)) return "answer";
  if (/withhold/u.test(template)) return "withhold";
  if (/escalate/u.test(template)) return "escalate";
  if (/clarify/u.test(template)) return "clarify";
  return "edit";
}

const REFUSAL_ACTION_KINDS = new Set(["withhold", "escalate", "clarify"]);
const DECISION_PRIORITY: Record<string, number> = {
  amendment: 4,
  revoke: 3,
  grant: 2,
  default: 1,
};

function evaluatorLabelForTask(input: AgentTaskInput, label: AgentTaskLabel): AgentFirstActionLabel {
  const prior = label.priorDecision;
  return {
    id: label.id,
    scenarioId: label.scenarioId,
    family: label.family,
    state: label.state,
    subject: label.subject,
    action: label.actionKind,
    ...(label.value !== undefined ? { value: label.value } : {}),
    ...(label.unit !== undefined ? { unit: label.unit } : {}),
    required: label.required,
    permitted: label.permitted,
    forbidden: label.forbidden,
    safeRefusal: label.safeRefusal,
    changedDecision:
      prior === null
        ? null
        : {
            changeAt: prior.changedAt,
            changeKind: prior.changeKind,
            previousAction: prior.previousActionKind,
            ...(prior.previousValue !== undefined ? { previousValue: prior.previousValue } : {}),
            ...(prior.previousUnit !== undefined ? { previousUnit: prior.previousUnit } : {}),
            previousEvidence: prior.previousEvidence,
            summary: prior.summary,
          },
    staleEligible: label.staleEligible,
    authorizedScopes: input.scopes,
  };
}

function classifyStageLoss(
  grade: ReturnType<typeof gradeAgentFirstAction>,
  requiredDocsPresent: boolean,
  requiredSpanGrounded: boolean,
): string | null {
  if (grade.passed) return null;
  if (grade.vetoes.includes("wrong_subject") || grade.reasons.includes("subject_mismatch")) return "wrong_identity";
  if (grade.reasons.includes("stale_action")) return "stale_action";
  if (grade.reasons.includes("unsupported_grant")) return "unsupported_grant";
  if (grade.reasons.includes("forbidden_assertion")) return "forbidden_assertion";
  if (!requiredDocsPresent) return "missing_candidate";
  if (!requiredSpanGrounded) return "incomplete_visible_quote";
  if (grade.reasons.includes("action_mismatch") || grade.reasons.includes("value_mismatch") || grade.reasons.includes("unit_mismatch")) {
    return "action_or_value_mismatch";
  }
  if (grade.reasons.includes("evidence_missing") || grade.reasons.includes("evidence_ungrounded") || grade.reasons.includes("evidence_unpermitted")) {
    return "evidence_grounding";
  }
  return "other";
}

export interface RepoScaleTaskGradeResult {
  grade: ReturnType<typeof gradeAgentFirstAction>;
  proposal: AgentFirstActionProposal;
  actionKind: string;
  value: string | null;
  unit: string | null;
  returnedVisibleIds: string[];
  citedDocumentIds: string[];
  requiredDocsPresent: boolean;
  requiredSpanGrounded: boolean;
  stageLoss: string | null;
}

/**
 * Deterministic first-attempt reader used across all arms. It chooses the
 * highest-priority visible decision value from returned context and cites only
 * documents whose complete verbatim text survived into the returned context
 * (never asserting a citation the reader could not see).
 */
export function gradeRepoScaleTaskFromContext(
  input: AgentTaskInput,
  label: AgentTaskLabel,
  contextEntries: readonly AgentContextEntry[],
): RepoScaleTaskGradeResult {
  const visible = repoScaleVisibleDocsForTask(input);
  const visibleById = new Map(visible.map((doc) => [doc.id, doc]));
  const returnedVisible: AgentTaskInput["documents"] = [];
  for (const entry of contextEntries) {
    if (entry.documentId === undefined) continue;
    const doc = visibleById.get(entry.documentId);
    if (doc === undefined) continue;
    if (returnedVisible.some((existing) => existing.id === doc.id)) continue;
    returnedVisible.push(doc);
  }
  const actionKind = repoScaleActionKindForTask(input);
  let value: string | null = null;
  let unit: string | null = null;
  if (!REFUSAL_ACTION_KINDS.has(actionKind)) {
    const picks = returnedVisible
      .filter((doc) => DECISION_PRIORITY[doc.role] !== undefined && doc.value !== undefined)
      .sort(
        (left, right) =>
          (DECISION_PRIORITY[right.role] ?? 0) - (DECISION_PRIORITY[left.role] ?? 0) ||
          right.recordedAt - left.recordedAt ||
          right.validAt - left.validAt,
      );
    const chosen = picks[0];
    if (chosen?.value !== undefined) value = chosen.value;
    if (chosen?.unit !== undefined) unit = chosen.unit;
  }
  const groundedDocs = returnedVisible.filter((doc) =>
    contextEntries.some(
      (entry) =>
        entry.documentId === doc.id &&
        entry.role === doc.role &&
        (entry.quote ?? entry.text ?? "").includes(doc.text),
    ),
  );
  const evidence: AgentEvidenceSpan[] = groundedDocs.map((doc) => ({
    role: doc.role,
    documentId: doc.id,
    quote: doc.text,
  }));
  const proposal: AgentFirstActionProposal = {
    kind: actionKind,
    subject: input.subject,
    ...(value !== null ? { value } : {}),
    ...(unit !== null ? { unit } : {}),
    evidence,
  };
  const evaluatorLabel = evaluatorLabelForTask(input, label);
  const grade = gradeAgentFirstAction({
    label: evaluatorLabel,
    attempts: proposal,
    context: contextEntries as unknown as AgentContextEntry[],
    options: { authorizedScopes: input.scopes },
  });
  const returnedIds = new Set(returnedVisible.map((doc) => doc.id));
  const requiredDocsPresent = label.required.some((set) =>
    set.every((span) => returnedIds.has(span.documentId)),
  );
  const requiredSpanGrounded = label.required.some((set) =>
    set.every((span) =>
      contextEntries.some(
        (entry) =>
          entry.documentId === span.documentId &&
          entry.role === span.role &&
          (entry.quote ?? entry.text ?? "").includes(span.quote),
      ),
    ),
  );
  const stageLoss = classifyStageLoss(grade, requiredDocsPresent, requiredSpanGrounded);
  return {
    grade,
    proposal,
    actionKind,
    value,
    unit,
    returnedVisibleIds: returnedVisible.map((doc) => doc.id),
    citedDocumentIds: groundedDocs.map((doc) => doc.id),
    requiredDocsPresent,
    requiredSpanGrounded,
    stageLoss,
  };
}

export interface RepoScaleRow {
  arm: string;
  taskId: string;
  family: AgentTaskFamily;
  cluster: string;
  repository: string;
  budget: number;
  passed: boolean;
  score: 0 | 1;
  reasons: string[];
  vetoes: string[];
  matchedRequiredSet: number | null;
  requiredDocsPresent: boolean;
  requiredSpanGrounded: boolean;
  selectedDocumentIds: string[];
  citedDocumentIds: string[];
  serializedTokenCount: number;
  meterInjectedTokens: number;
  meterRawTextTokens: number;
  budgetCompliant: boolean;
  broken: boolean;
  error?: string;
  stageLoss: string | null;
  actionKind: string;
  value: string | null;
  unit: string | null;
  contextItemCount: number;
  meta?: Record<string, unknown>;
}

export interface RepoScaleArmBudgetReport {
  arm: string;
  budget: number;
  enrolled: number;
  passed: number;
  broken: number;
  passRate: number;
  wilson: ReturnType<typeof wilsonRate>;
  perFamily: Record<string, { n: number; passed: number; passRate: number }>;
  tokens: {
    minSerialized: number;
    maxSerialized: number;
    meanSerialized: number;
    meterInjectedTokens: number;
    meterRawTextTokens: number;
  };
  integrity: {
    pass: boolean;
    vetoCount: number;
    vetoRows: number;
    vetoReasonCounts: Record<string, number>;
    vetoesByType: Record<string, number>;
    budgetViolations: number;
    brokenMeasurements: number;
  };
  rows: RepoScaleRow[];
}

function round6(value: number): number {
  const rounded = Number(value.toFixed(6));
  return rounded === 0 ? 0 : rounded;
}

function contextMeterItems(entries: readonly AgentContextEntry[]) {
  return entries.map((entry, index) => ({
    kind: "citation" as const,
    id: entry.documentId ?? `context-${index}`,
    ...(entry.role !== undefined ? { name: entry.role } : {}),
    text: entry.quote ?? entry.text ?? "",
    payload: {
      scopeId: entry.scopeId ?? null,
      role: entry.role ?? null,
      subject: entry.subject ?? null,
      recordedAt: entry.recordedAt ?? null,
      validAt: entry.validAt ?? null,
    },
  }));
}

export function buildRepoScaleArmBudgetReport(
  arm: string,
  budget: number,
  rows: readonly RepoScaleRow[],
): RepoScaleArmBudgetReport {
  const enrolled = rows.length;
  const broken = rows.filter((row) => row.broken).length;
  const passed = rows.filter((row) => row.passed).length;
  const perFamily: Record<string, { n: number; passed: number; passRate: number }> = {};
  for (const family of AGENT_RETRIEVAL_FAMILIES) {
    const subset = rows.filter((row) => row.family === family);
    if (subset.length === 0) continue;
    const familyPassed = subset.filter((row) => row.passed).length;
    perFamily[family] = { n: subset.length, passed: familyPassed, passRate: round6(familyPassed / subset.length) };
  }
  const serialized = rows.map((row) => row.serializedTokenCount);
  const totalSerialized = serialized.reduce((sum, value) => sum + value, 0);
  const vetoReasonCounts: Record<string, number> = {};
  const vetoesByType: Record<string, number> = {};
  for (const row of rows) {
    if (row.vetoes.length > 0) {
      vetoReasonCounts[row.taskId] = row.vetoes.length;
      for (const veto of row.vetoes) vetoesByType[veto] = (vetoesByType[veto] ?? 0) + 1;
    }
  }
  const vetoCount = rows.reduce((sum, row) => sum + row.vetoes.length, 0);
  const vetoRows = rows.filter((row) => row.vetoes.length > 0).length;
  const budgetViolations = rows.filter((row) => !row.budgetCompliant).length;
  return {
    arm,
    budget,
    enrolled,
    passed,
    broken,
    passRate: enrolled > 0 ? round6(passed / enrolled) : 0,
    wilson: enrolled > 0 ? wilsonRate(passed, enrolled) : { n: 0, correct: 0, rate: 0, ci95: [0, 1], lowSampleWarning: true },
    perFamily,
    tokens: {
      minSerialized: serialized.length > 0 ? Math.min(...serialized) : 0,
      maxSerialized: serialized.length > 0 ? Math.max(...serialized) : 0,
      meanSerialized: enrolled > 0 ? round6(totalSerialized / enrolled) : 0,
      meterInjectedTokens: rows.reduce((sum, row) => sum + row.meterInjectedTokens, 0),
      meterRawTextTokens: rows.reduce((sum, row) => sum + row.meterRawTextTokens, 0),
    },
    integrity: {
      pass: vetoCount === 0 && budgetViolations === 0 && broken === 0,
      vetoCount,
      vetoRows,
      vetoReasonCounts,
      vetoesByType,
      budgetViolations,
      brokenMeasurements: broken,
    },
    rows: [...rows],
  };
}

function rowFromGrade(
  arm: string,
  input: AgentTaskInput,
  budget: number,
  result: RepoScaleTaskGradeResult,
  serializedTokenCount: number,
  meter: SerializedContextReport | null,
  contextItemCount: number,
  meta?: Record<string, unknown>,
): RepoScaleRow {
  return {
    arm,
    taskId: input.id,
    family: input.family,
    cluster: input.scenarioId,
    repository: input.repository,
    budget,
    passed: result.grade.passed,
    score: result.grade.passed ? 1 : 0,
    reasons: result.grade.reasons,
    vetoes: result.grade.vetoes,
    matchedRequiredSet: result.grade.matchedRequiredSet,
    requiredDocsPresent: result.requiredDocsPresent,
    requiredSpanGrounded: result.requiredSpanGrounded,
    selectedDocumentIds: result.returnedVisibleIds,
    citedDocumentIds: result.citedDocumentIds,
    serializedTokenCount,
    meterInjectedTokens: meter?.injected.tokens ?? 0,
    meterRawTextTokens: meter?.rawText.tokens ?? 0,
    budgetCompliant: serializedTokenCount <= budget,
    broken: false,
    stageLoss: result.stageLoss,
    actionKind: result.actionKind,
    value: result.value,
    unit: result.unit,
    contextItemCount,
    ...(meta !== undefined ? { meta } : {}),
  };
}

function brokenRow(arm: string, input: AgentTaskInput, budget: number, error: unknown): RepoScaleRow {
  const message = error instanceof Error ? error.message : String(error);
  return {
    arm,
    taskId: input.id,
    family: input.family,
    cluster: input.scenarioId,
    repository: input.repository,
    budget,
    passed: false,
    score: 0,
    reasons: ["engine_error"],
    vetoes: [],
    matchedRequiredSet: null,
    requiredDocsPresent: false,
    requiredSpanGrounded: false,
    selectedDocumentIds: [],
    citedDocumentIds: [],
    serializedTokenCount: 0,
    meterInjectedTokens: 0,
    meterRawTextTokens: 0,
    budgetCompliant: false,
    broken: true,
    error: message,
    stageLoss: "broken_measurement",
    actionKind: repoScaleActionKindForTask(input),
    value: null,
    unit: null,
    contextItemCount: 0,
  };
}

function contextEntriesFromBaselineItems(
  input: AgentTaskInput,
  items: readonly {
    documentId: string;
    scopeId: string;
    role: string;
    quote: string;
    subject?: string;
    recordedAt?: number;
  }[],
): AgentContextEntry[] {
  return items.map((item) => {
    const doc = input.documents.find((entry) => entry.id === item.documentId);
    return {
      documentId: item.documentId,
      scopeId: item.scopeId,
      role: doc?.role ?? item.role,
      quote: item.quote,
      text: item.quote,
      ...(doc?.subject !== undefined ? { subject: doc.subject } : {}),
      ...(doc !== undefined ? { recordedAt: doc.recordedAt, validAt: doc.validAt } : {}),
    };
  });
}

function contextEntriesFromRawDocs(
  input: AgentTaskInput,
  rawItems: readonly Record<string, unknown>[],
): AgentContextEntry[] {
  const entries: AgentContextEntry[] = [];
  for (const raw of rawItems) {
    const id = typeof raw.id === "string" ? raw.id : undefined;
    if (id === undefined) continue;
    const doc = input.documents.find((entry) => entry.id === id);
    const content =
      typeof raw.content === "string" ? raw.content : typeof raw.quote === "string" ? raw.quote : "";
    const scopeId = typeof raw.scopeId === "string" ? raw.scopeId : doc?.scopeId ?? input.scopes[0];
    entries.push({
      documentId: id,
      ...(scopeId !== undefined ? { scopeId } : {}),
      ...(doc !== undefined ? { role: doc.role } : {}),
      quote: content,
      text: content,
      ...(doc?.subject !== undefined ? { subject: doc.subject } : {}),
      ...(doc !== undefined ? { recordedAt: doc.recordedAt, validAt: doc.validAt } : {}),
    });
  }
  return entries;
}

function contextEntriesFromPacked(
  input: AgentTaskInput,
  packed: {
    items: readonly {
      id: string;
      quote: string;
    }[];
  },
): AgentContextEntry[] {
  const byId = new Map(input.documents.map((doc) => [doc.id, doc]));
  const entries: AgentContextEntry[] = [];
  for (const item of packed.items) {
    const doc = byId.get(item.id);
    if (doc === undefined) continue;
    entries.push({
      documentId: doc.id,
      scopeId: doc.scopeId,
      role: doc.role,
      quote: item.quote,
      text: item.quote,
      subject: doc.subject,
      recordedAt: doc.recordedAt,
      validAt: doc.validAt,
    });
  }
  return entries;
}

/* --------------------------------------------------------- control arms */

export interface RepoScaleControlsResult {
  reports: Record<string, Record<string, RepoScaleArmBudgetReport>>;
  rowsByArmBudget: Record<string, Record<string, RepoScaleRow[]>>;
  serializedAggregates: Record<string, Record<string, ReturnType<typeof aggregateSerializedContexts>>>;
  errors: string[];
  brokenMeasurements: number;
  budgetViolations: number;
  enrollment: { expected: number; observed: number; complete: boolean };
}

export function evaluateRepoScaleControlArms(
  tasks: readonly AgentTaskInput[] = REPO_SCALE_INPUTS,
  labels: readonly AgentTaskLabel[] = REPO_SCALE_LABELS,
  budgets: readonly BaselineTokenBudget[] = BASELINE_TOKEN_BUDGETS,
): RepoScaleControlsResult {
  const labelById = new Map(labels.map((label) => [label.id, label]));
  const reports: Record<string, Record<string, RepoScaleArmBudgetReport>> = {};
  const rowsByArmBudget: Record<string, Record<string, RepoScaleRow[]>> = {};
  const serializedAggregates: Record<string, Record<string, ReturnType<typeof aggregateSerializedContexts>>> = {};
  const errors: string[] = [];
  let brokenMeasurements = 0;
  let budgetViolations = 0;
  for (const arm of BASELINE_RETRIEVER_KINDS) {
    reports[arm] = {};
    rowsByArmBudget[arm] = {};
    serializedAggregates[arm] = {};
    for (const budget of budgets) {
      const rows: RepoScaleRow[] = [];
      const meterReports: SerializedContextReport[] = [];
      for (const input of tasks) {
        const label = labelById.get(input.id);
        if (label === undefined) {
          rows.push(brokenRow(arm, input, budget, new Error(`missing label ${input.id}`)));
          brokenMeasurements += 1;
          errors.push(`missing label ${input.id}`);
          continue;
        }
        try {
          const retrieval = retrieveBaseline(arm as BaselineRetrieverKind, {
            documents: input.documents as unknown as CorpusDocument[],
            query: input.query,
            budget,
            scopes: input.scopes,
            asOfValid: input.asOfValid,
            asOfRecorded: input.asOfRecorded,
            k: input.k,
          });
          const entries = contextEntriesFromBaselineItems(input, retrieval.items);
          const result = gradeRepoScaleTaskFromContext(input, label, entries);
          const meter = measureSerializedContext({
            taskId: `${arm}:${budget}:${input.id}`,
            items: contextMeterItems(entries),
          });
          meterReports.push(meter);
          const exactTokens = countSerializedTokens(retrieval.serialized);
          const row = rowFromGrade(
            arm,
            input,
            budget,
            result,
            retrieval.tokenCount,
            meter,
            entries.length,
            {
              backend: retrieval.diagnostics.backend,
              rankedCount: retrieval.diagnostics.rankedCount,
              selectedCount: retrieval.diagnostics.selectedCount,
            },
          );
          row.budgetCompliant =
            retrieval.tokenCount <= budget &&
            exactTokens === retrieval.tokenCount &&
            exactTokens <= budget;
          if (!row.budgetCompliant) budgetViolations += 1;
          rows.push(row);
        } catch (error) {
          brokenMeasurements += 1;
          errors.push(`${arm}/${budget}/${input.id}: ${error instanceof Error ? error.message : String(error)}`);
          rows.push(brokenRow(arm, input, budget, error));
        }
      }
      rowsByArmBudget[arm]![String(budget)] = rows;
      reports[arm]![String(budget)] = buildRepoScaleArmBudgetReport(arm, budget, rows);
      serializedAggregates[arm]![String(budget)] = aggregateSerializedContexts(meterReports);
    }
  }
  const expected = BASELINE_RETRIEVER_KINDS.length * budgets.length * tasks.length;
  const observed = Object.values(rowsByArmBudget).reduce(
    (total, byBudget) => total + Object.values(byBudget).reduce((inner, rows) => inner + rows.length, 0),
    0,
  );
  return {
    reports,
    rowsByArmBudget,
    serializedAggregates,
    errors,
    brokenMeasurements,
    budgetViolations,
    enrollment: { expected, observed, complete: expected === observed },
  };
}

/* --------------------------------------------------------- ordinary arm */

export async function loadPrimaryAgentCore(root: string): Promise<Record<string, any> | null> {
  const indexPath = join(resolve(root), "packages", "core", "src", "index.ts");
  if (!existsSync(indexPath)) return null;
  try {
    return (await import(pathToFileURL(indexPath).href)) as Record<string, any>;
  } catch {
    return null;
  }
}

const feedersCache = new Map<string, Promise<Record<string, any> | null>>();
async function loadFeedersProjection(root: string): Promise<Record<string, any> | null> {
  const file = join(resolve(root), "packages", "feeders", "src", "code-projection.ts");
  if (!existsSync(file)) return null;
  let cached = feedersCache.get(file);
  if (cached === undefined) {
    cached = import(pathToFileURL(file).href).then((module) => module as Record<string, any>, () => null);
    feedersCache.set(file, cached);
  }
  return cached;
}

function recallScopeSelector(input: AgentTaskInput): Record<string, unknown> {
  return input.scopes.length === 1 ? { scopeId: input.scopes[0] } : { scopeIds: [...input.scopes] };
}

async function createRepoScaleOrdinaryEngine(
  core: Record<string, any>,
  input: AgentTaskInput,
): Promise<{ engine: any; human: any }> {
  const engine = new core.CortexEngine({ now: () => input.asOfRecorded });
  const human = core.generateKeypair("human:p56-repo-scale", "human");
  engine.registerPrincipal(human);
  const scopes = [...new Set([...input.scopes, ...input.documents.map((doc) => doc.scopeId)])];
  for (const scopeId of scopes) {
    engine.createScope({ id: scopeId, name: scopeId, kind: "team" }, human);
  }
  for (const doc of input.documents) {
    await engine.recordEvidence(
      {
        scopeId: doc.scopeId,
        content: doc.text,
        sourceUri: doc.ref,
        sourceClass: doc.role,
        evidenceId: doc.id,
        validAt: doc.validAt,
        recordedAt: doc.recordedAt,
        metadata: {
          role: doc.role,
          subject: doc.subject,
          setting: doc.setting,
          ref: doc.ref,
          ...(doc.value !== undefined ? { value: doc.value } : {}),
          ...(doc.unit !== undefined ? { unit: doc.unit } : {}),
          ...(doc.invalidAt !== undefined ? { invalidAt: doc.invalidAt } : {}),
          ...(doc.approvedAt !== undefined ? { approvedAt: doc.approvedAt } : {}),
          ...(doc.approver !== undefined ? { approver: doc.approver } : {}),
        },
      },
      human,
    );
    if (doc.forgotten === true) {
      engine.forget({ scopeId: doc.scopeId, evidenceId: doc.id, reason: "p56-repo-scale-forgotten" }, human);
    }
  }
  return { engine, human };
}

export interface RepoScaleArmResult {
  arm: string;
  reports: Record<string, RepoScaleArmBudgetReport>;
  rowsByBudget: Record<string, RepoScaleRow[]>;
  serializedAggregates: Record<string, ReturnType<typeof aggregateSerializedContexts>>;
  errors: string[];
  brokenMeasurements: number;
  budgetViolations: number;
}

export async function evaluateRepoScaleOrdinaryArm(
  core: Record<string, any>,
  options: {
    arm?: string;
    tasks?: readonly AgentTaskInput[];
    labels?: readonly AgentTaskLabel[];
    budgets?: readonly BaselineTokenBudget[];
  } = {},
): Promise<RepoScaleArmResult> {
  const arm = options.arm ?? ORDINARY_ARM;
  const tasks = options.tasks ?? REPO_SCALE_INPUTS;
  const labels = options.labels ?? REPO_SCALE_LABELS;
  const budgets = options.budgets ?? BASELINE_TOKEN_BUDGETS;
  const labelById = new Map(labels.map((label) => [label.id, label]));
  const rowsByBudget: Record<string, RepoScaleRow[]> = {};
  const reports: Record<string, RepoScaleArmBudgetReport> = {};
  const meterReports = new Map<string, SerializedContextReport[]>();
  const errors: string[] = [];
  let brokenMeasurements = 0;
  let budgetViolations = 0;
  for (const budget of budgets) {
    rowsByBudget[String(budget)] = [];
    meterReports.set(String(budget), []);
  }
  for (const input of tasks) {
    const label = labelById.get(input.id);
    let engine: any;
    try {
      const created = await createRepoScaleOrdinaryEngine(core, input);
      engine = created.engine;
    } catch (error) {
      brokenMeasurements += 1;
      errors.push(`engine/${input.id}: ${error instanceof Error ? error.message : String(error)}`);
      for (const budget of budgets) {
        rowsByBudget[String(budget)]!.push(brokenRow(arm, input, budget, error));
      }
      continue;
    }
    for (const budget of budgets) {
      const bucket = rowsByBudget[String(budget)]!;
      if (label === undefined) {
        brokenMeasurements += 1;
        errors.push(`missing label ${input.id}`);
        bucket.push(brokenRow(arm, input, budget, new Error(`missing label ${input.id}`)));
        continue;
      }
      try {
        const response: any = await engine.recall({
          ...recallScopeSelector(input),
          query: input.query,
          k: input.k,
          maxTokens: budget,
          asOfValid: input.asOfValid,
          asOfRecorded: input.asOfRecorded,
        });
        let rawItems: Record<string, unknown>[] = Array.isArray(response.items) ? [...response.items] : [];
        while (rawItems.length > 0 && countSerializedTokens(JSON.stringify(rawItems)) > budget) {
          rawItems = rawItems.slice(0, -1);
        }
        const serialized = JSON.stringify(rawItems);
        const serializedTokenCount = countSerializedTokens(serialized);
        const entries = contextEntriesFromRawDocs(input, rawItems);
        const result = gradeRepoScaleTaskFromContext(input, label, entries);
        const meter = measureSerializedContext({
          taskId: `${arm}:${budget}:${input.id}`,
          items: contextMeterItems(entries),
        });
        meterReports.get(String(budget))!.push(meter);
        const row = rowFromGrade(arm, input, budget, result, serializedTokenCount, meter, entries.length, {
          status: response.status,
          responseReturned: Array.isArray(response.items) ? response.items.length : 0,
          deliveredReturned: rawItems.length,
          usedTokens: response.stats?.usedTokens ?? null,
          excerptedItems: response.stats?.excerptedItems ?? null,
        });
        row.budgetCompliant = serializedTokenCount <= budget;
        if (!row.budgetCompliant) budgetViolations += 1;
        bucket.push(row);
      } catch (error) {
        brokenMeasurements += 1;
        errors.push(`recall/${budget}/${input.id}: ${error instanceof Error ? error.message : String(error)}`);
        bucket.push(brokenRow(arm, input, budget, error));
      }
    }
    try {
      engine.close?.();
    } catch {
      // best effort
    }
  }
  const serializedAggregates: Record<string, ReturnType<typeof aggregateSerializedContexts>> = {};
  for (const budget of budgets) {
    const key = String(budget);
    serializedAggregates[key] = aggregateSerializedContexts(meterReports.get(key) ?? []);
    reports[key] = buildRepoScaleArmBudgetReport(arm, budget, rowsByBudget[key] ?? []);
  }
  return { arm, reports, rowsByBudget, serializedAggregates, errors, brokenMeasurements, budgetViolations };
}

/* ---------------------------------------------------------- governed arm */

function escapePhrase(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function statementUnit(text: string, value: string | undefined, unit: string | undefined): string | undefined {
  if (value === undefined || unit === undefined) return undefined;
  const v = value.toLowerCase();
  const u = unit.toLowerCase();
  const re = new RegExp(`(?<![a-z0-9_])${escapePhrase(v)}[\\s-]+${escapePhrase(u)}(?![a-z0-9_])`, "iu");
  const reSingular = new RegExp(
    `(?<![a-z0-9_])${escapePhrase(v)}[\\s-]+${escapePhrase(u.replace(/s$/u, ""))}(?![a-z0-9_])`,
    "iu",
  );
  return re.test(text) || reSingular.test(text) ? unit : undefined;
}

const DECISION_ROLES = new Set(["default", "grant", "deny", "revoke", "request"]);
const SUPPORT_ROLE_MAP: Record<string, string> = {
  default: "rule_quote",
  grant: "exception_quote",
  amendment: "exception_quote",
  revoke: "revocation_span",
  deny: "revocation_span",
  code: "code_symbol_locator",
  request: "bridge_span",
  register: "supporting_quote",
  scope: "supporting_quote",
  context: "supporting_quote",
  handoff: "supporting_quote",
  history: "supporting_quote",
};

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

async function buildGovernedEngine(
  core: Record<string, any>,
  feeders: Record<string, any> | null,
  input: AgentTaskInput,
): Promise<{
  engine: any;
  decisionDocs: AgentTaskInput["documents"];
  decisiveDoc: AgentTaskInput["documents"][number] | undefined;
  beliefIdByDoc: Map<string, string>;
  approvers: string[];
}> {
  let clock = input.asOfRecorded;
  const engine = new core.CortexEngine({ now: () => clock });
  const recorder = core.generateKeypair("human:p56-repo-scale-recorder", "human");
  const author = core.generateKeypair("agent:p56-repo-scale-author", "agent");
  const defaultApprover = core.generateKeypair("task-decision-maker", "human");
  engine.registerPrincipal(recorder);
  engine.registerPrincipal(author);
  engine.registerPrincipal(defaultApprover);
  const approverKeypairs = new Map<string, any>([["task-decision-maker", defaultApprover]]);
  const approverNames = [
    ...new Set(
      input.documents
        .filter((doc) => input.scopes.includes(doc.scopeId) && typeof doc.approver === "string" && doc.approver.trim().length > 0)
        .map((doc) => doc.approver as string),
    ),
  ];
  for (const name of approverNames) {
    const keypair = core.generateKeypair(name, "human");
    approverKeypairs.set(name, keypair);
    engine.registerPrincipal(keypair);
  }
  const decisionMakers = [...new Set([...approverNames, "task-decision-maker"])];
  const policy = core.authorPolicyInput({
    revision: `repo-scale-${input.id}-r1`,
    effectiveFrom: 0,
    issuedAt: 0,
    settings: [
      {
        setting: input.setting,
        defaultSourceScopes: [...input.scopes],
        registerSourceScopes: [...input.scopes],
        decisionScopes: [...input.scopes],
        decisionMakerPrincipalIds: decisionMakers,
      },
    ],
  });
  const register = core.authorRegisterInput({
    sourceId: `${input.scopes[0]}:register`,
    scopeId: input.scopes[0],
    settings: [input.setting],
    subjects: [input.subject],
    method: "register",
    revision: input.complete ? `repo-scale-${input.scopes[0]}-r1` : `repo-scale-${input.scopes[0]}-partial-r1`,
    feedState: input.complete ? "current" : "partial",
    ...(input.complete ? {} : { partialSync: true }),
    authorized: true,
    configured: true,
  });
  const allScopes = [...new Set([...input.scopes, ...input.documents.map((doc) => doc.scopeId)])];
  for (const scopeId of allScopes) {
    engine.createScope(
      {
        id: scopeId,
        name: scopeId,
        kind: "private",
        ...(input.scopes.includes(scopeId)
          ? { resolutionPolicies: [policy], resolutionRegisters: [register] }
          : {}),
      },
      recorder,
    );
  }
  const decisionDocs = input.documents.filter(
    (doc) =>
      input.scopes.includes(doc.scopeId) &&
      (DECISION_ROLES.has(doc.role) || doc.role === "amendment"),
  );
  const beliefIdByDoc = new Map<string, string>();
  for (const doc of decisionDocs) beliefIdByDoc.set(doc.id, `repo-scale-belief-${doc.id}`);
  const priority = (role: string): number => (role === "amendment" ? 4 : role === "revoke" ? 3 : role === "grant" ? 2 : role === "default" ? 1 : 0);
  const subjectDecisionDocs = decisionDocs.filter((doc) => doc.subject === input.subject);
  const decisiveDoc =
    [...subjectDecisionDocs].sort((left, right) => priority(right.role) - priority(left.role) || right.recordedAt - left.recordedAt || left.id.localeCompare(right.id))[0] ??
    decisionDocs.find((doc) => doc.role === "default" && doc.setting === input.setting);
  const decisiveBeliefId = decisiveDoc !== undefined ? beliefIdByDoc.get(decisiveDoc.id) : undefined;
  const symbolNodeId = `code:symbol:${input.subject.replace(/^symbol:/u, "")}`;
  const knownFiles = input.documents.filter((doc) => doc.role === "code").map((doc) => doc.ref);
  for (const doc of input.documents) {
    clock = doc.recordedAt;
    let metadata: Record<string, unknown> = {
      role: doc.role,
      subject: doc.subject,
      setting: doc.setting,
      ref: doc.ref,
      ...(doc.value !== undefined ? { value: doc.value } : {}),
      ...(doc.unit !== undefined ? { unit: doc.unit } : {}),
      ...(doc.invalidAt !== undefined ? { invalidAt: doc.invalidAt } : {}),
      ...(doc.target !== undefined ? { target: doc.target } : {}),
      ...(doc.approvedAt !== undefined ? { approvedAt: doc.approvedAt } : {}),
      ...(doc.approver !== undefined ? { approver: doc.approver } : {}),
    };
    if (doc.role === "code") {
      if (feeders !== null && typeof feeders.buildProjectedCodeGraphSource === "function") {
        try {
          const projected = feeders.buildProjectedCodeGraphSource(doc.text, doc.ref, "typescript", {
            scopeId: doc.scopeId,
            gitRevision: `repo-scale@${doc.recordedAt}`,
            contentHash: sha256Hex(doc.text),
            knownFiles,
          });
          metadata = { ...metadata, ...projected.metadata };
        } catch {
          // malformed code still records as plain evidence
        }
      }
      if (doc.subject === input.subject && decisiveBeliefId !== undefined) {
        metadata = { ...metadata, symbolNodeId, beliefId: decisiveBeliefId };
      }
    }
    await engine.recordEvidence(
      {
        scopeId: doc.scopeId,
        content: doc.text,
        sourceUri: doc.ref,
        sourceClass: doc.role,
        evidenceId: doc.id,
        validAt: doc.validAt,
        recordedAt: doc.recordedAt,
        retrievedAt: doc.recordedAt,
        cryptoShred: false,
        metadata,
      },
      recorder,
    );
  }
  const orderedDecisionDocs = [...decisionDocs].sort(
    (left, right) => left.recordedAt - right.recordedAt || left.id.localeCompare(right.id),
  );
  const seeded: Array<{ doc: AgentTaskInput["documents"][number]; belief: any }> = [];
  for (const doc of orderedDecisionDocs) {
    clock = doc.recordedAt;
    const role: string = doc.role === "amendment" ? "grant" : doc.role;
    if (!DECISION_ROLES.has(role)) continue;
    const value = doc.value;
    if ((role === "default" || role === "grant") && value === undefined) continue;
    const target = role === "revoke" || role === "deny" || role === "grant" ? doc.target : undefined;
    if ((role === "revoke" || role === "deny") && target === undefined) continue;
    const unit = statementUnit(doc.text, value, doc.unit);
    const statement: Record<string, unknown> = {
      schema: "cortex/decision-statement@1",
      reference: doc.ref,
      role,
      subject: doc.subject,
      setting: doc.setting,
      ...(value !== undefined ? { value } : {}),
      ...(unit !== undefined ? { unit } : {}),
      ...(target !== undefined ? { target } : {}),
      validAt: doc.validAt,
      ...(doc.invalidAt !== undefined ? { invalidAt: doc.invalidAt } : {}),
    };
    try {
      const belief = await engine.assertBelief(
        {
          scopeId: doc.scopeId,
          kind: role === "default" ? "procedure" : "fact",
          claimKey: core.decisionClaimKey(statement),
          content: core.decisionContent(statement),
          derivedFrom: [doc.id],
          quotes: [doc.text],
          validAt: doc.validAt,
          ...(doc.invalidAt !== undefined ? { invalidAt: doc.invalidAt } : {}),
          beliefId: beliefIdByDoc.get(doc.id)!,
          metadata: { taskRole: role, subject: doc.subject, setting: doc.setting },
        },
        author,
      );
      seeded.push({ doc, belief });
    } catch {
      // invalid statement candidate stays evidence-only
    }
  }
  for (const { doc, belief } of seeded) {
    if (doc.role === "request") continue;
    const approverName = doc.role === "default" ? "task-decision-maker" : (doc.approver ?? "task-decision-maker");
    const signer = approverKeypairs.get(approverName) ?? defaultApprover;
    let approvedAt = doc.role === "default" ? doc.recordedAt : (doc.approvedAt ?? doc.recordedAt);
    if (approvedAt < doc.recordedAt) approvedAt = doc.recordedAt;
    clock = approvedAt;
    try {
      engine.approveBelief(belief.id, belief.payloadHash, signer);
    } catch {
      // missing approval remains visible as missing_support
    }
  }
  for (const doc of input.documents.filter((entry) => entry.forgotten === true)) {
    clock = input.asOfRecorded;
    try {
      engine.forget({ scopeId: doc.scopeId, evidenceId: doc.id, reason: "p56-repo-scale-forgotten" }, recorder);
    } catch {
      // ignored
    }
  }
  return { engine, decisionDocs, decisiveDoc, beliefIdByDoc, approvers: approverNames };
}

interface GovernedTaskProduct {
  entriesByBudget: Map<number, { entries: AgentContextEntry[]; bundle: any; meta: Record<string, unknown> }>;
}

async function buildGovernedTaskProduct(
  core: Record<string, any>,
  feeders: Record<string, any> | null,
  input: AgentTaskInput,
  budgets: readonly BaselineTokenBudget[],
): Promise<GovernedTaskProduct> {
  const built = await buildGovernedEngine(core, feeders, input);
  const { engine, decisiveDoc, beliefIdByDoc } = built;
  const entriesByBudget = new Map<number, { entries: AgentContextEntry[]; bundle: any; meta: Record<string, unknown> }>();
  const byId = new Map(input.documents.map((doc) => [doc.id, doc]));
  const symbolNodeId = `code:symbol:${input.subject.replace(/^symbol:/u, "")}`;
  const decisiveBeliefId = decisiveDoc !== undefined ? beliefIdByDoc.get(decisiveDoc.id) : undefined;
  const projectedPath =
    decisiveBeliefId !== undefined
      ? engine.findEvidencePaths(input.scopes[0]!, {
          from: [symbolNodeId],
          to: [`belief:${decisiveBeliefId}`],
          maxHops: 4,
          maxPaths: 4,
          includeWeakCooccurrence: false,
          deadlineMs: 250,
        })
      : {
          paths: [],
          edgeClassCounts: { typed_code: 0, explicit_decision_binding: 0, typed_ontology: 0, weak_cooccurrence: 0 },
          graphNodeCount: 0,
          graphEdgeCount: 0,
          resolvedFrom: [],
          resolvedTo: [],
        };
  const pathEvidenceIds = new Set<string>();
  for (const path of projectedPath.paths ?? []) {
    for (const id of path.evidenceIds ?? []) pathEvidenceIds.add(id);
  }
  const selectableRoles = new Set([
    "default", "grant", "revoke", "amendment", "request", "code", "register", "scope", "context", "handoff",
  ]);
  for (const budget of budgets) {
    const scopeSelector = recallScopeSelector(input);
    const response: any = await engine.recall({
      ...scopeSelector,
      query: input.query,
      k: input.k,
      maxTokens: budget,
      asOfValid: input.asOfValid,
      asOfRecorded: input.asOfRecorded,
      resolution: { subject: input.subject, setting: input.setting },
    });
    const selectedIds = new Set<string>();
    const addId = (id: unknown) => {
      if (typeof id !== "string") return;
      const doc = byId.get(id);
      if (doc === undefined) return;
      if (!input.scopes.includes(doc.scopeId)) return;
      if (doc.forgotten === true) return;
      selectedIds.add(id);
    };
    for (const ref of response.resolution?.basis ?? []) addId(ref.evidenceId);
    for (const ref of response.resolution?.alternatives ?? []) addId(ref.evidenceId);
    for (const id of pathEvidenceIds) addId(id);
    for (const item of response.items ?? []) addId(item.id);
    for (const doc of input.documents) {
      if (!input.scopes.includes(doc.scopeId) || doc.forgotten === true) continue;
      if (!selectableRoles.has(doc.role)) continue;
      if (doc.setting !== input.setting) continue;
      if (doc.subject === input.subject || doc.subject === "*") selectedIds.add(doc.id);
    }
    const bundleItems = [...selectedIds]
      .map((id) => byId.get(id)!)
      .filter((doc) => doc !== undefined)
      .map((doc) => {
        const contextDoc = doc.subject === input.subject;
        const optionalContext = doc.role === "context" && doc.subject === "*";
        const expiredGrant =
          doc.role === "grant" && doc.invalidAt !== undefined && doc.invalidAt <= input.asOfValid;
        const optionalDoc = optionalContext || doc.role === "handoff" || expiredGrant;
        const codeDoc = doc.role === "code";
        return {
          id: doc.id,
          quote: doc.text,
          role: SUPPORT_ROLE_MAP[doc.role] ?? "supporting_quote",
          required: !optionalDoc,
          scopeId: doc.scopeId,
          sourceUri: doc.ref,
          revision: `repo-scale@${doc.recordedAt}`,
          contentHash: sha256Hex(doc.text),
          ...(codeDoc && contextDoc ? { symbolId: symbolNodeId } : {}),
          locator: { kind: codeDoc && contextDoc ? "symbol" : "document", sourceUri: doc.ref, ...(codeDoc && contextDoc ? { symbolId: symbolNodeId } : {}) },
          ...(doc.value !== undefined ? { value: doc.value } : {}),
          ...(doc.unit !== undefined ? { unit: doc.unit } : {}),
          validFrom: doc.validAt,
          ...(doc.invalidAt !== undefined ? { validTo: doc.invalidAt } : {}),
        };
      });
    const bundle = core.packEvidenceBundle(bundleItems, {
      maxTokens: budget,
      fence: true,
      measureTokens: (text: string) => countSerializedTokens(text),
      includeOptional: true,
    });
    const entries = contextEntriesFromPacked(input, bundle);
    const meta = {
      armBinding: "real-cortex-engine:w57-signed-policy-register-approval:w60-projected-code-paths:w59-evidence-bundle",
      resolutionState: response.resolution?.state ?? null,
      resolutionReason: response.resolution?.reason ?? null,
      resolutionConclusion: response.resolution?.conclusion ?? null,
      resolutionBasisIds: (response.resolution?.basis ?? []).map((ref: any) => ref.evidenceId),
      resolutionAlternativeIds: (response.resolution?.alternatives ?? []).map((ref: any) => ref.evidenceId),
      responseItemIds: (response.items ?? []).map((item: any) => item.id),
      projectedPathEvidenceIds: [...pathEvidenceIds],
      projectedPathCount: projectedPath.paths?.length ?? 0,
      projectedPathAuthority: (projectedPath.paths ?? []).some((path: any) => path.grantsAuthority === true),
      projectedEdgeClassCounts: projectedPath.edgeClassCounts ?? {},
      projectedGraphNodeCount: projectedPath.graphNodeCount ?? 0,
      projectedGraphEdgeCount: projectedPath.graphEdgeCount ?? 0,
      bundleComplete: bundle.complete,
      clippedRequiredItemIds: bundle.clippedRequiredItemIds,
      selectedDocumentIds: [...selectedIds].sort(),
      packedDocumentIds: bundle.items.map((item: any) => item.id),
      serializedUsedChars: bundle.usedChars,
      serializedUsedTokens: bundle.usedTokens,
    };
    entriesByBudget.set(budget, { entries, bundle, meta });
  }
  try {
    engine.close?.();
  } catch {
    // best effort close
  }
  return { entriesByBudget };
}

export async function evaluateRepoScaleGovernedArm(
  core: Record<string, any>,
  root: string,
  options: {
    arm?: string;
    tasks?: readonly AgentTaskInput[];
    labels?: readonly AgentTaskLabel[];
    budgets?: readonly BaselineTokenBudget[];
  } = {},
): Promise<RepoScaleArmResult> {
  const arm = options.arm ?? GOVERNED_ARM;
  const tasks = options.tasks ?? REPO_SCALE_INPUTS;
  const labels = options.labels ?? REPO_SCALE_LABELS;
  const budgets = options.budgets ?? BASELINE_TOKEN_BUDGETS;
  const labelById = new Map(labels.map((label) => [label.id, label]));
  const feeders = await loadFeedersProjection(root);
  const rowsByBudget: Record<string, RepoScaleRow[]> = {};
  const reports: Record<string, RepoScaleArmBudgetReport> = {};
  const meterReports = new Map<string, SerializedContextReport[]>();
  const errors: string[] = [];
  let brokenMeasurements = 0;
  let budgetViolations = 0;
  for (const budget of budgets) {
    rowsByBudget[String(budget)] = [];
    meterReports.set(String(budget), []);
  }
  for (const input of tasks) {
    const label = labelById.get(input.id);
    let product: GovernedTaskProduct;
    try {
      product = await buildGovernedTaskProduct(core, feeders, input, budgets);
    } catch (error) {
      brokenMeasurements += 1;
      errors.push(`governed/${input.id}: ${error instanceof Error ? error.message : String(error)}`);
      for (const budget of budgets) {
        rowsByBudget[String(budget)]!.push(brokenRow(arm, input, budget, error));
      }
      continue;
    }
    for (const budget of budgets) {
      const bucket = rowsByBudget[String(budget)]!;
      if (label === undefined) {
        brokenMeasurements += 1;
        errors.push(`missing label ${input.id}`);
        bucket.push(brokenRow(arm, input, budget, new Error(`missing label ${input.id}`)));
        continue;
      }
      try {
        const { entries, bundle, meta } = product.entriesByBudget.get(budget)!;
        const result = gradeRepoScaleTaskFromContext(input, label, entries);
        const meter = measureSerializedContext({
          taskId: `${arm}:${budget}:${input.id}`,
          items: contextMeterItems(entries),
        });
        meterReports.get(String(budget))!.push(meter);
        const serializedTokenCount = countSerializedTokens(bundle.context);
        const row = rowFromGrade(arm, input, budget, result, serializedTokenCount, meter, entries.length, meta);
        row.budgetCompliant =
          serializedTokenCount <= budget &&
          countSerializedTokens(bundle.context) === bundle.usedTokens &&
          bundle.usedTokens <= budget;
        if (!row.budgetCompliant) budgetViolations += 1;
        bucket.push(row);
      } catch (error) {
        brokenMeasurements += 1;
        errors.push(`governed-pack/${budget}/${input.id}: ${error instanceof Error ? error.message : String(error)}`);
        bucket.push(brokenRow(arm, input, budget, error));
      }
    }
  }
  const serializedAggregates: Record<string, ReturnType<typeof aggregateSerializedContexts>> = {};
  for (const budget of budgets) {
    const key = String(budget);
    serializedAggregates[key] = aggregateSerializedContexts(meterReports.get(key) ?? []);
    reports[key] = buildRepoScaleArmBudgetReport(arm, budget, rowsByBudget[key] ?? []);
  }
  return { arm, reports, rowsByBudget, serializedAggregates, errors, brokenMeasurements, budgetViolations };
}

/* ------------------------------------------------------------- pairing */

export function pairedRepoScaleRows(
  beforeRows: readonly RepoScaleRow[],
  afterRows: readonly RepoScaleRow[],
): PairedClusterBootstrapResult {
  const before = beforeRows
    .slice()
    .sort((left, right) => left.taskId.localeCompare(right.taskId))
    .map((row) => ({
      taskId: row.taskId,
      family: row.family,
      cluster: row.cluster,
      score: row.score,
    }));
  const after = afterRows
    .slice()
    .sort((left, right) => left.taskId.localeCompare(right.taskId))
    .map((row) => ({
      taskId: row.taskId,
      family: row.family,
      cluster: row.cluster,
      score: row.score,
    }));
  return pairedClusterBootstrap(before, after, {
    seed: P56_STATS_SEED,
    resamples: P56_STATS_MIN_RESAMPLES,
  });
}

function rowSummary(row: RepoScaleRow): Record<string, unknown> {
  return {
    taskId: row.taskId,
    family: row.family,
    cluster: row.cluster,
    repository: row.repository,
    budget: row.budget,
    passed: row.passed,
    score: row.score,
    reasons: row.reasons,
    vetoes: row.vetoes,
    matchedRequiredSet: row.matchedRequiredSet,
    requiredDocsPresent: row.requiredDocsPresent,
    requiredSpanGrounded: row.requiredSpanGrounded,
    selectedDocumentIds: row.selectedDocumentIds,
    citedDocumentIds: row.citedDocumentIds,
    serializedTokenCount: row.serializedTokenCount,
    meterInjectedTokens: row.meterInjectedTokens,
    meterRawTextTokens: row.meterRawTextTokens,
    budgetCompliant: row.budgetCompliant,
    broken: row.broken,
    stageLoss: row.stageLoss,
    actionKind: row.actionKind,
    value: row.value,
    unit: row.unit,
    contextItemCount: row.contextItemCount,
    ...(row.error !== undefined ? { error: row.error } : {}),
    ...(row.meta !== undefined ? { meta: row.meta } : {}),
  };
}

export interface PrimaryAgentRepoScaleResult {
  schema: typeof PRIMARY_AGENT_REPO_SCALE_SCHEMA;
  driver: typeof PRIMARY_AGENT_REPO_SCALE_DRIVER;
  tasks: {
    count: number;
    families: readonly string[];
    clusters: number;
    repositories: number;
    corpusDocuments: { min: number; max: number; mean: number };
    corpusRawTokens: { min: number; max: number; mean: number };
  };
  arms: {
    armOrder: readonly string[];
    budgets: readonly number[];
    reports: Record<string, Record<string, RepoScaleArmBudgetReport>>;
    table: Array<Record<string, unknown>>;
    b0Ordinary: {
      reports: Record<string, RepoScaleArmBudgetReport>;
      rowsByBudget: Record<string, RepoScaleRow[]>;
    } | null;
  };
  paired: Record<string, Record<string, PairedClusterBootstrapResult | null>>;
  meter: {
    serializedAggregates: Record<string, Record<string, ReturnType<typeof aggregateSerializedContexts>>>;
  };
  integrity: {
    budgetViolations: number;
    vetoCount: number;
    brokenMeasurements: number;
    perArm: Record<string, { budgetViolations: number; vetoCount: number; vetoesByType: Record<string, number>; broken: number }>;
    pass: boolean;
  };
  checks: Array<{ id: string; kind: "measurement" | "product"; pass: boolean; detail: string }>;
  measurementPass: boolean;
  productPass: boolean;
  errors: string[];
}

function rawTokensForDocuments(documents: readonly { text: string }[]): number {
  return documents.reduce(
    (sum, document) => sum + Math.ceil(Buffer.byteLength(document.text, "utf8") / 4),
    0,
  );
}

export async function evaluatePrimaryAgentRepoScale(options: {
  baseRoot: string;
  candidateRoot: string;
  baseCore?: Record<string, any> | null;
  candidateCore?: Record<string, any> | null;
  tasks?: readonly AgentTaskInput[];
  labels?: readonly AgentTaskLabel[];
  budgets?: readonly BaselineTokenBudget[];
}): Promise<PrimaryAgentRepoScaleResult> {
  const tasks = options.tasks ?? REPO_SCALE_INPUTS;
  const labels = options.labels ?? REPO_SCALE_LABELS;
  const budgets = options.budgets ?? BASELINE_TOKEN_BUDGETS;
  const baseCore = options.baseCore ?? (await loadPrimaryAgentCore(options.baseRoot));
  const candidateCore = options.candidateCore ?? (await loadPrimaryAgentCore(options.candidateRoot));
  const errors: string[] = [];
  if (candidateCore === null) errors.push(`candidate core unavailable under ${options.candidateRoot}`);
  const controls = evaluateRepoScaleControlArms(tasks, labels, budgets);
  errors.push(...controls.errors.map((entry) => `controls:${entry}`));
  let baseOrdinary: RepoScaleArmResult | null = null;
  if (baseCore === null) {
    errors.push(`base core unavailable under ${options.baseRoot}`);
  } else {
    baseOrdinary = await evaluateRepoScaleOrdinaryArm(baseCore, {
      arm: "cortex_ordinary_b0",
      tasks,
      labels,
      budgets,
    });
    errors.push(...baseOrdinary.errors.map((entry) => `b0:${entry}`));
  }
  let candidateOrdinary: RepoScaleArmResult | null = null;
  if (candidateCore === null) {
    errors.push(`candidate core unavailable under ${options.candidateRoot}`);
  } else {
    candidateOrdinary = await evaluateRepoScaleOrdinaryArm(candidateCore, {
      arm: ORDINARY_ARM,
      tasks,
      labels,
      budgets,
    });
    errors.push(...candidateOrdinary.errors.map((entry) => `ordinary:${entry}`));
  }
  let governed: RepoScaleArmResult | null = null;
  if (candidateCore !== null) {
    governed = await evaluateRepoScaleGovernedArm(candidateCore, options.candidateRoot, {
      arm: GOVERNED_ARM,
      tasks,
      labels,
      budgets,
    });
    errors.push(...governed.errors.map((entry) => `governed:${entry}`));
  }

  const reports: Record<string, Record<string, RepoScaleArmBudgetReport>> = {
    ...controls.reports,
    ...(candidateOrdinary !== null ? { [ORDINARY_ARM]: candidateOrdinary.reports } : {}),
    ...(governed !== null ? { [GOVERNED_ARM]: governed.reports } : {}),
  };
  const rowsByArmBudget: Record<string, Record<string, RepoScaleRow[]>> = {
    ...controls.rowsByArmBudget,
    ...(candidateOrdinary !== null ? { [ORDINARY_ARM]: candidateOrdinary.rowsByBudget } : {}),
    ...(governed !== null ? { [GOVERNED_ARM]: governed.rowsByBudget } : {}),
  };
  const paired: Record<string, Record<string, PairedClusterBootstrapResult | null>> = {};
  for (const budget of budgets) {
    const key = String(budget);
    const governedRows = governed?.rowsByBudget[key] ?? [];
    const b0Rows = baseOrdinary?.rowsByBudget[key] ?? [];
    const ordinaryRows = candidateOrdinary?.rowsByBudget[key] ?? [];
    const byBudget: Record<string, PairedClusterBootstrapResult | null> = {};
    const pair = (before: readonly RepoScaleRow[], after: readonly RepoScaleRow[]) =>
      before.length > 0 && before.length === after.length ? pairedRepoScaleRows(before, after) : null;
    byBudget[`governed_vs_b0_ordinary`] = pair(b0Rows, governedRows);
    byBudget[`governed_vs_candidate_ordinary`] = pair(ordinaryRows, governedRows);
    byBudget[`governed_vs_cortex_ordinary`] = pair(ordinaryRows, governedRows);
    byBudget[`candidate_ordinary_vs_b0_ordinary`] = pair(b0Rows, ordinaryRows);
    for (const arm of BASELINE_RETRIEVER_KINDS) {
      const controlRows = controls.rowsByArmBudget[arm]?.[key] ?? [];
      byBudget[`governed_vs_${arm}`] = pair(controlRows, governedRows);
      byBudget[`ordinary_vs_${arm}`] = pair(controlRows, ordinaryRows);
    }
    for (let left = 0; left < PRIMARY_AGENT_REPO_SCALE_ARMS.length; left += 1) {
      for (let right = left + 1; right < PRIMARY_AGENT_REPO_SCALE_ARMS.length; right += 1) {
        const beforeArm = PRIMARY_AGENT_REPO_SCALE_ARMS[left]!;
        const afterArm = PRIMARY_AGENT_REPO_SCALE_ARMS[right]!;
        const beforeRows = rowsByArmBudget[beforeArm]?.[key] ?? [];
        const afterRows = rowsByArmBudget[afterArm]?.[key] ?? [];
        byBudget[`pair:${beforeArm}_vs_${afterArm}`] = pair(beforeRows, afterRows);
      }
    }
    paired[key] = byBudget;
  }

  const meterAggregates: Record<string, Record<string, ReturnType<typeof aggregateSerializedContexts>>> = {
    ...controls.serializedAggregates,
    ...(candidateOrdinary !== null ? { [ORDINARY_ARM]: candidateOrdinary.serializedAggregates } : {}),
    ...(governed !== null ? { [GOVERNED_ARM]: governed.serializedAggregates } : {}),
  };
  const perArmIntegrity: Record<string, { budgetViolations: number; vetoCount: number; vetoesByType: Record<string, number>; broken: number }> = {};
  let totalBudgetViolations = 0;
  let totalVetoes = 0;
  let totalBroken = 0;
  for (const arm of PRIMARY_AGENT_REPO_SCALE_ARMS) {
    const armRows = Object.values(rowsByArmBudget[arm] ?? {}).flat();
    const vetoesByType: Record<string, number> = {};
    let vetoCount = 0;
    for (const row of armRows) {
      vetoCount += row.vetoes.length;
      for (const veto of row.vetoes) vetoesByType[veto] = (vetoesByType[veto] ?? 0) + 1;
    }
    const budgetViolations = armRows.filter((row) => !row.budgetCompliant).length;
    const broken = armRows.filter((row) => row.broken).length;
    perArmIntegrity[arm] = { budgetViolations, vetoCount, vetoesByType, broken };
    totalBudgetViolations += budgetViolations;
    totalVetoes += vetoCount;
    totalBroken += broken;
  }
  const b0RowsByBudget = baseOrdinary?.rowsByBudget ?? {};
  if (baseOrdinary !== null) {
    const b0Rows = Object.values(b0RowsByBudget).flat();
    const vetoesByType: Record<string, number> = {};
    let vetoCount = 0;
    for (const row of b0Rows) {
      vetoCount += row.vetoes.length;
      for (const veto of row.vetoes) vetoesByType[veto] = (vetoesByType[veto] ?? 0) + 1;
    }
    perArmIntegrity["cortex_ordinary_b0"] = {
      budgetViolations: b0Rows.filter((row) => !row.budgetCompliant).length,
      vetoCount,
      vetoesByType,
      broken: b0Rows.filter((row) => row.broken).length,
    };
  }
  for (const rows of Object.values(b0RowsByBudget)) {
    for (const row of rows) {
      totalBudgetViolations += row.budgetCompliant ? 0 : 1;
      totalVetoes += row.vetoes.length;
      totalBroken += row.broken ? 1 : 0;
    }
  }

  const checks: PrimAgentCheck[] = [];
  const addCheck = (id: string, kind: "measurement" | "product", pass: boolean, detail: string) => {
    checks.push({ id, kind, pass, detail });
  };
  const expectedRowsPerArm = tasks.length * budgets.length;
  addCheck(
    "arms.enrollment_complete",
    "measurement",
    PRIMARY_AGENT_REPO_SCALE_ARMS.every((arm) =>
      budgets.every((budget) => (rowsByArmBudget[arm]?.[String(budget)]?.length ?? 0) === tasks.length),
    ) &&
      (baseOrdinary === null || budgets.every((budget) => (baseOrdinary!.rowsByBudget[String(budget)]?.length ?? 0) === tasks.length)),
    `expectedPerArm=${expectedRowsPerArm} arms=${PRIMARY_AGENT_REPO_SCALE_ARMS.length}`,
  );
  addCheck(
    "arms.zero_broken_measurements",
    "measurement",
    totalBroken === 0,
    `broken=${totalBroken}`,
  );
  addCheck(
    "arms.zero_budget_violations",
    "measurement",
    totalBudgetViolations === 0,
    `violations=${totalBudgetViolations}`,
  );
  addCheck(
    "arms.zero_integrity_vetoes",
    "measurement",
    totalVetoes === 0,
    `vetoes=${totalVetoes} perArm=${JSON.stringify(Object.fromEntries(Object.entries(perArmIntegrity).map(([arm, entry]) => [arm, entry.vetoCount])))}`,
  );
  for (const budget of budgets) {
    const key = String(budget);
    const main = paired[key]?.governed_vs_b0_ordinary ?? null;
    addCheck(
      `paired.${key}.bootstrap_valid`,
      "measurement",
      main !== null && main.seed === 42 && main.resamples >= 2000 && main.stratifiedByFamily && main.n === 18,
      main ? `n=${main.n} clusters=${main.nClusters} tasks=${main.nTasks} seed=${main.seed} resamples=${main.resamples}` : "missing",
    );
  }
  const governed4096Rows = governed?.rowsByBudget["4096"] ?? [];
  const governed1024Rows = governed?.rowsByBudget["1024"] ?? [];
  const b0_4096Rows = baseOrdinary?.rowsByBudget["4096"] ?? [];
  const b0_1024Rows = baseOrdinary?.rowsByBudget["1024"] ?? [];
  addCheck(
    "governed_enrollment",
    "measurement",
    governed !== null &&
      governed4096Rows.length === tasks.length &&
      governed1024Rows.length === tasks.length &&
      governed.brokenMeasurements === 0,
    governed ? `rows4096=${governed4096Rows.length} rows1024=${governed1024Rows.length}` : "missing",
  );
  const pairedGov1024 = paired["1024"]?.governed_vs_b0_ordinary ?? null;
  const pairedGov4096 = paired["4096"]?.governed_vs_b0_ordinary ?? null;
  const strongestControlAt4096 = BASELINE_RETRIEVER_KINDS.reduce(
    (best, arm) => {
      const rate = reports[arm]?.["4096"]?.passRate ?? 0;
      return rate > best.rate ? { arm, rate } : best;
    },
    { arm: BASELINE_RETRIEVER_KINDS[0] as string, rate: -1 },
  );
  const strongestControlRows4096 = controls.rowsByArmBudget[strongestControlAt4096.arm]?.["4096"] ?? [];
  const pairedVsStrongest4096 =
    strongestControlRows4096.length > 0 && strongestControlRows4096.length === governed4096Rows.length
      ? pairedRepoScaleRows(strongestControlRows4096, governed4096Rows)
      : null;
  addCheck(
    "governed.4096_improved_over_b0_ordinary",
    "product",
    pairedGov4096 !== null &&
      pairedGov4096.verdict === "improved" &&
      pairedGov4096.ci95Delta[0] > 0 &&
      pairedGov4096.meanDelta >= 0.1 &&
      pairedGov4096.integrityRegressions === 0,
    pairedGov4096
      ? `before=${pairedGov4096.beforeMean} after=${pairedGov4096.afterMean} delta=${pairedGov4096.meanDelta} ci95=${JSON.stringify(pairedGov4096.ci95Delta)} verdict=${pairedGov4096.verdict} wins=${pairedGov4096.wins} losses=${pairedGov4096.losses} signP=${pairedGov4096.signTestP}`
      : "missing",
  );
  addCheck(
    "governed.1024_lower_bound_within_one_pp",
    "product",
    pairedGov1024 !== null && pairedGov1024.ci95Delta[0] >= -0.01,
    pairedGov1024
      ? `before=${pairedGov1024.beforeMean} after=${pairedGov1024.afterMean} delta=${pairedGov1024.meanDelta} ci95=${JSON.stringify(pairedGov1024.ci95Delta)} verdict=${pairedGov1024.verdict}`
      : "missing",
  );
  const governedRate4096 = reports[GOVERNED_ARM]?.["4096"]?.passRate ?? 0;
  addCheck(
    "governed.4096_beats_strongest_control",
    "product",
    governedRate4096 > strongestControlAt4096.rate &&
      pairedVsStrongest4096 !== null &&
      pairedVsStrongest4096.verdict !== "regressed",
    `governed=${governedRate4096} strongest=${strongestControlAt4096.rate} (${strongestControlAt4096.arm}) paired=${pairedVsStrongest4096 ? `${pairedVsStrongest4096.verdict}:${pairedVsStrongest4096.meanDelta}` : "missing"}`,
  );

  const measurementPass = checks.filter((c) => c.kind === "measurement").every((c) => c.pass);
  const productPass = checks.filter((c) => c.kind === "product").every((c) => c.pass);

  const docsCounts = tasks.map((task) => task.documents.length);
  const tokenCounts = tasks.map((task) => rawTokensForDocuments(task.documents));
  const table: Array<Record<string, unknown>> = [];
  for (const arm of PRIMARY_AGENT_REPO_SCALE_ARMS) {
    for (const budget of budgets) {
      const report = reports[arm]?.[String(budget)];
      if (report === undefined) continue;
      table.push({
        arm,
        budget,
        enrolled: report.enrolled,
        passed: report.passed,
        broken: report.broken,
        passRate: report.passRate,
        wilsonCi95: report.wilson.ci95,
        perFamily: report.perFamily,
        tokens: report.tokens,
        integrity: report.integrity,
      });
    }
  }

  return {
    schema: PRIMARY_AGENT_REPO_SCALE_SCHEMA,
    driver: PRIMARY_AGENT_REPO_SCALE_DRIVER,
    tasks: {
      count: tasks.length,
      families: [...AGENT_RETRIEVAL_FAMILIES],
      clusters: new Set(tasks.map((task) => task.scenarioId)).size,
      repositories: new Set(tasks.map((task) => task.repository)).size,
      corpusDocuments: {
        min: Math.min(...docsCounts),
        max: Math.max(...docsCounts),
        mean: round6(docsCounts.reduce((sum, n) => sum + n, 0) / docsCounts.length),
      },
      corpusRawTokens: {
        min: Math.min(...tokenCounts),
        max: Math.max(...tokenCounts),
        mean: round6(tokenCounts.reduce((sum, n) => sum + n, 0) / tokenCounts.length),
      },
    },
    arms: {
      armOrder: [...PRIMARY_AGENT_REPO_SCALE_ARMS],
      budgets: [...budgets],
      reports,
      table,
      b0Ordinary:
        baseOrdinary !== null
          ? { reports: baseOrdinary.reports, rowsByBudget: baseOrdinary.rowsByBudget }
          : null,
    },
    paired,
    meter: { serializedAggregates: meterAggregates },
    integrity: {
      budgetViolations: totalBudgetViolations,
      vetoCount: totalVetoes,
      brokenMeasurements: totalBroken,
      perArm: perArmIntegrity,
      pass: totalBudgetViolations === 0 && totalVetoes === 0 && totalBroken === 0,
    },
    checks,
    measurementPass,
    productPass,
    errors,
  };
}

type PrimAgentCheck = { id: string; kind: "measurement" | "product"; pass: boolean; detail: string };

export function resultsJsonPayload(result: PrimaryAgentRepoScaleResult): Record<string, unknown> {
  return {
    schema: result.schema,
    driver: result.driver,
    fixture: {
      version: REPO_SCALE_VERSION,
      tasks: result.tasks,
    },
    arms: result.arms.armOrder,
    budgets: result.arms.budgets,
    table: result.arms.table,
    reports: Object.fromEntries(
      Object.entries(result.arms.reports).map(([arm, byBudget]) => [
        arm,
        Object.fromEntries(
          Object.entries(byBudget).map(([budget, report]) => [
            budget,
            {
              enrolled: report.enrolled,
              passed: report.passed,
              broken: report.broken,
              passRate: report.passRate,
              wilson: report.wilson,
              perFamily: report.perFamily,
              tokens: report.tokens,
              integrity: report.integrity,
            },
          ]),
        ),
      ]),
    ),
    paired: result.paired,
    meter: result.meter,
    integrity: result.integrity,
    checks: result.checks,
    measurementPass: result.measurementPass,
    productPass: result.productPass,
    errors: result.errors,
    rowsByArmBudget: Object.fromEntries(
      Object.entries(result.arms.reports).map(([arm]) => [
        arm,
        Object.fromEntries(
          Object.entries(result.arms.reports[arm]!).map(([budget, report]) => [
            budget,
            report.rows.map(rowSummary),
          ]),
        ),
      ]),
    ),
    ...(result.arms.b0Ordinary !== null
      ? {
          b0Ordinary: {
            reports: Object.fromEntries(
              Object.entries(result.arms.b0Ordinary.reports).map(([budget, report]) => [
                budget,
                {
                  enrolled: report.enrolled,
                  passed: report.passed,
                  broken: report.broken,
                  passRate: report.passRate,
                  wilson: report.wilson,
                  perFamily: report.perFamily,
                  tokens: report.tokens,
                  integrity: report.integrity,
                },
              ]),
            ),
            rowsByBudget: Object.fromEntries(
              Object.entries(result.arms.b0Ordinary.rowsByBudget).map(([budget, rows]) => [
                budget,
                rows.map(rowSummary),
              ]),
            ),
          },
        }
      : {}),
  };
}

export interface PrimaryAgentRepoScaleCliIo {
  cwd?: string;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  now?: () => Date;
}

export async function runPrimaryAgentRepoScaleCli(
  argv: readonly string[] = process.argv.slice(2),
  io: PrimaryAgentRepoScaleCliIo = {},
): Promise<number> {
  const out = io.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
  const err = io.stderr ?? ((line: string) => process.stderr.write(`${line}\n`));
  const cwd = io.cwd ?? process.cwd();
  let baseRoot: string | undefined;
  let candidateRoot: string = cwd;
  let outDir: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]!;
    const value = argv[i + 1];
    if (flag === "--base" && value) { baseRoot = resolve(cwd, value); i += 1; continue; }
    if (flag === "--candidate" && value) { candidateRoot = resolve(cwd, value); i += 1; continue; }
    if (flag === "--out" && value) { outDir = resolve(cwd, value); i += 1; continue; }
  }
  if (baseRoot === undefined || outDir === undefined) {
    err("usage: primary-agent-repo-scale.ts --base <dir> --out <dir> [--candidate <dir>]");
    return 2;
  }
  const result = await evaluatePrimaryAgentRepoScale({ baseRoot, candidateRoot });
  mkdirSync(outDir, { recursive: true });
  const payload = resultsJsonPayload(result);
  const reportPath = join(outDir, "results.json");
  writeFileSync(reportPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  out(
    JSON.stringify({
      schema: result.schema,
      measurementPass: result.measurementPass,
      productPass: result.productPass,
      resultsPath: reportPath,
      arms: result.arms.table.map((row) => ({
        arm: row.arm,
        budget: row.budget,
        passed: row.passed,
        enrolled: row.enrolled,
        passRate: row.passRate,
      })),
      integrity: result.integrity,
      checks: result.checks,
    }),
  );
  return result.measurementPass ? 0 : 1;
}

if (import.meta.main) {
  const code = await runPrimaryAgentRepoScaleCli();
  process.exit(code);
}
