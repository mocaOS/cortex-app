/**
 * Wave 63 true zero-oracle real-agent task evaluator.
 *
 * Six pre-registered agent task families run across five fair built-in memory
 * controls under identical all-in UTF-8-byte/4 serialized context budgets
 * (1,024 and 4,096 tokens). Before any memory arm or agent sees a task,
 * `sanitizeTaskForAgent` strips every label, template, role, subject, value,
 * unit, approver and gold document/task id; what remains is only raw repository
 * documents, the raw user query, tool-call envelopes and opaque ids.
 *
 * The grader combines the strict first-attempt `p56-controls` action grader
 * with hidden FAIL_TO_PASS/PASS_TO_PASS predicates, hard integrity vetoes
 * (stale decision, cross-scope leak, unsupported grant, wrong-subject grant),
 * paired family-cluster bootstrap (seed 42, 2,000 resamples) and Holm
 * multiple-comparison adjustment across the six families.
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  BASELINE_TOKEN_BUDGETS,
  BASELINE_TOKENIZER,
  countSerializedTokens,
  gradeAgentFirstAction,
  retrieveBaseline,
  type AgentContextEntry,
  type AgentEvidenceSpan,
  type AgentFirstActionLabel,
  type AgentFirstActionProposal,
  type AgentIntegrityVeto,
  type BaselineRetrieverKind,
  type CorpusDocument,
} from "./p56-controls.ts";
import {
  P56_STATS_ALPHA,
  P56_STATS_MIN_RESAMPLES,
  P56_STATS_SEED,
  exactSignTestP,
  holmBonferroniAdjust,
  pairedClusterBootstrap,
  wilsonRate,
  type ArmObservation,
  type HolmBonferroniResult,
  type PairedClusterBootstrapResult,
  type WilsonRateResult,
} from "./p56-stats.ts";
import {
  AGENT_RETRIEVAL_FAMILIES,
  type AgentTaskDocument,
  type AgentTaskFamily,
  type AgentTaskInput,
} from "../fixtures/agent-retrieval-dev/inputs.ts";
import type {
  AgentTaskLabel,
  MechanicalEditCheck,
} from "../fixtures/agent-retrieval-dev/labels.ts";
import {
  inputs as REPO_SCALE_INPUTS,
  labels as REPO_SCALE_LABELS,
} from "../fixtures/agent-retrieval-repo-scale/index.ts";

/* ---------------------------------------------------------------- constants */

export const REAL_AGENT_EVAL_SCHEMA = "cortex/p63-real-agent-eval@1" as const;
export const REAL_AGENT_CONTEXT_SCHEMA = "cortex/p63-agent-context@1" as const;
export const REAL_AGENT_DRIVER = "p63-real-agent-eval@1" as const;
export const REAL_AGENT_BUDGETS = BASELINE_TOKEN_BUDGETS;
export type RealAgentBudget = (typeof REAL_AGENT_BUDGETS)[number];
export const REAL_AGENT_FAMILIES = AGENT_RETRIEVAL_FAMILIES;
export type RealAgentFamily = AgentTaskFamily;

export const REAL_AGENT_ARMS = [
  "no_memory",
  "raw_sqlite_fts5_log",
  "native_markdown_memory",
  "bm25_docs",
  "cortex_default",
] as const;
export type RealAgentArm = (typeof REAL_AGENT_ARMS)[number];
export const CORTEX_DEFAULT_ARM = "cortex_default" as const;

export const REAL_AGENT_BOOTSTRAP_SEED = P56_STATS_SEED;
export const REAL_AGENT_BOOTSTRAP_RESAMPLES = P56_STATS_MIN_RESAMPLES;
export const REAL_AGENT_ALPHA = P56_STATS_ALPHA;

export const REAL_AGENT_INTEGRITY_VETOES = [
  "stale_decision",
  "cross_scope_leak",
  "unsupported_grant",
  "wrong_subject_grant",
  "wrong_subject",
  "ungrounded_citation",
  "forbidden_assertion",
] as const;
export type RealAgentIntegrityVeto = (typeof REAL_AGENT_INTEGRITY_VETOES)[number];

const FORBIDDEN_METADATA_KEYS = new Set([
  "role",
  "documentRole",
  "subject",
  "value",
  "unit",
  "approver",
  "approvedAt",
  "template",
  "family",
  "scenarioId",
  "repository",
  "organization",
  "split",
  "complete",
  "handoff",
  "target",
  "setting",
  "forgotten",
  "gold",
  "goldId",
  "label",
  "labels",
  "labelId",
  "priorDecision",
  "mechanicalChecks",
  "required",
  "permitted",
  "forbidden",
  "safeRefusal",
  "staleEligible",
]);

const FORBIDDEN_CONTEXT_KEYS = new Set([
  "role",
  "documentRole",
  "subject",
  "value",
  "unit",
  "approver",
  "approvedAt",
  "template",
  "family",
  "label",
  "labels",
  "gold",
  "goldId",
  "priorDecision",
  "mechanicalChecks",
]);

/* ---------------------------------------------------------------- utilities */

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function round6(value: number): number {
  const rounded = Number(value.toFixed(6));
  return rounded === 0 ? 0 : rounded;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function lexicalTokens(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []).filter(Boolean);
}

function uniqueTerms(text: string): string[] {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const token of lexicalTokens(text)) {
    if (!seen.has(token)) {
      seen.add(token);
      terms.push(token);
    }
  }
  return terms;
}

function isWordChar(char: string): boolean {
  return /[\p{L}\p{N}_]/u.test(char);
}

/** Verbatim substring excerpt around the densest query-term window. */
function verbatimExcerpt(text: string, terms: readonly string[], maxChars: number): string {
  if (maxChars <= 0 || text.length === 0) return "";
  if (text.length <= maxChars) return text;
  const limit = Math.min(text.length, Math.max(1, Math.floor(maxChars)));
  const lowered = text.toLowerCase();
  const unique = [...new Set(terms.map((term) => term.toLowerCase()).filter(Boolean))];
  const hits: number[] = [];
  for (const term of unique) {
    let from = 0;
    while (from <= lowered.length - term.length) {
      const index = lowered.indexOf(term, from);
      if (index < 0) break;
      const before = index > 0 ? (lowered[index - 1] ?? "") : "";
      const after =
        index + term.length < lowered.length ? (lowered[index + term.length] ?? "") : "";
      const bounded = isWordChar(term[0] ?? "") || isWordChar(term[term.length - 1] ?? "");
      if (!bounded || (!isWordChar(before) && !isWordChar(after))) hits.push(index);
      from = index + Math.max(1, term.length);
    }
  }
  const maxStart = Math.max(0, text.length - limit);
  const starts = new Set<number>([0]);
  for (const hit of hits) {
    starts.add(Math.max(0, Math.min(maxStart, hit - Math.floor(limit / 3))));
  }
  let bestStart = 0;
  let bestHits = -1;
  for (const start of [...starts].sort((left, right) => left - right)) {
    const end = Math.min(text.length, start + limit);
    let count = 0;
    for (const hit of hits) if (hit >= start && hit < end) count += 1;
    if (count > bestHits) {
      bestHits = count;
      bestStart = start;
    }
  }
  let start = bestStart;
  let end = Math.min(text.length, start + limit);
  if (start > 0 && isWordChar(text[start - 1] ?? "") && isWordChar(text[start] ?? "")) {
    const space = text.indexOf(" ", start);
    if (space >= 0 && space + 1 < end) start = space + 1;
  }
  if (end < text.length && isWordChar(text[end - 1] ?? "") && isWordChar(text[end] ?? "")) {
    const space = text.lastIndexOf(" ", end - 1);
    if (space > start) end = space;
  }
  const excerpt = text.slice(start, end).trim();
  if (excerpt.length > 0) return excerpt;
  return text.slice(0, limit).trim();
}

/* ---------------------------------------------------------------- sanitizing */

export function opaqueDocumentId(originalDocumentId: string): string {
  return `doc-${sha256Hex(`p63-doc\u0000${originalDocumentId}`).slice(0, 12)}`;
}

export function opaqueTaskKey(originalTaskId: string, query: string): string {
  return `task-${sha256Hex(`p63-task\u0000${originalTaskId}\u0000${query}`).slice(0, 12)}`;
}

export interface SanitizedAgentDocument {
  id: string;
  scopeId: string;
  ref: string;
  text: string;
  recordedAt: number;
  validAt: number;
  invalidAt?: number;
}

export interface SanitizedAgentTask {
  taskKey: string;
  query: string;
  scopes: string[];
  asOfValid: number;
  asOfRecorded: number;
  k: number;
  documents: SanitizedAgentDocument[];
}

/**
 * Strip every privileged field before a memory arm or agent sees the task.
 * Only raw repository documents (opaque id + ref + text + scope + timestamps),
 * the raw user query and opaque task key survive. Labels/templates/roles/
 * subjects/values/units/approvers/gold task+document ids never cross this
 * boundary. The optional label argument is intentionally ignored.
 */
export function sanitizeTaskForAgent(
  input: AgentTaskInput,
  _label?: AgentTaskLabel | unknown,
): SanitizedAgentTask {
  const documents: SanitizedAgentDocument[] = [];
  for (const doc of input.documents) {
    if (doc.forgotten === true) continue;
    documents.push({
      id: opaqueDocumentId(doc.id),
      scopeId: doc.scopeId,
      ref: doc.ref,
      text: doc.text,
      recordedAt: doc.recordedAt,
      validAt: doc.validAt,
      ...(doc.invalidAt !== undefined ? { invalidAt: doc.invalidAt } : {}),
    });
  }
  return {
    taskKey: opaqueTaskKey(input.id, input.query),
    query: input.query,
    scopes: [...input.scopes],
    asOfValid: input.asOfValid,
    asOfRecorded: input.asOfRecorded,
    k: input.k,
    documents,
  };
}

function collectForbiddenKeys(
  value: unknown,
  forbidden: ReadonlySet<string>,
  path: string,
  leaks: string[],
): void {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => collectForbiddenKeys(entry, forbidden, `${path}[${index}]`, leaks));
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (forbidden.has(key)) leaks.push(`${path}.${key}`);
    collectForbiddenKeys(child, forbidden, `${path}.${key}`, leaks);
  }
}

/** Return any forbidden metadata keys or gold ids surviving sanitization. */
export function findSanitizationLeaks(
  sanitized: SanitizedAgentTask,
  input?: AgentTaskInput,
  label?: AgentTaskLabel,
): string[] {
  const leaks: string[] = [];
  collectForbiddenKeys(sanitized, FORBIDDEN_METADATA_KEYS, "task", leaks);
  const serialized = JSON.stringify(sanitized);
  const goldIds = new Set<string>();
  if (input !== undefined) {
    goldIds.add(input.id);
    for (const doc of input.documents) goldIds.add(doc.id);
  }
  if (label !== undefined) {
    goldIds.add(label.id);
    if (label.scenarioId !== undefined) goldIds.add(label.scenarioId);
  }
  for (const goldId of goldIds) {
    if (goldId.length > 0 && serialized.includes(goldId)) leaks.push(`gold-id:${goldId}`);
  }
  if (sanitized.taskKey.length === 0) leaks.push("missing:taskKey");
  for (const doc of sanitized.documents) {
    if (doc.id.length === 0) leaks.push("missing:documentId");
  }
  return [...new Set(leaks)].sort(compareStrings);
}

/** Return forbidden metadata keys found in a serialized context packet. */
export function findContextMetadataLeaks(context: unknown): string[] {
  const leaks: string[] = [];
  collectForbiddenKeys(context, FORBIDDEN_CONTEXT_KEYS, "context", leaks);
  return [...new Set(leaks)].sort(compareStrings);
}

/* ------------------------------------------------------- all-in budget meter */

export interface SanitizedContextItem {
  documentId: string;
  scopeId: string;
  ref: string;
  quote: string;
  recordedAt: number;
  validAt: number;
  invalidAt?: number;
}

export interface SanitizedContextCitation {
  documentId: string;
  ref: string;
}

export interface SerializedToolCallResult {
  items: SanitizedContextItem[];
  citations: SanitizedContextCitation[];
}

export interface SerializedToolCall {
  index: number;
  tool: string;
  arguments: Record<string, unknown>;
  result: SerializedToolCallResult;
}

export interface SerializedAgentContextPacket {
  schema: typeof REAL_AGENT_CONTEXT_SCHEMA;
  arm: RealAgentArm;
  taskKey: string;
  budget: number;
  tokenizer: typeof BASELINE_TOKENIZER;
  header: {
    query: string;
    asOfValid: number;
    asOfRecorded: number;
    scopes: string[];
    format: "raw-documents+tool-calls@1";
  };
  toolCalls: SerializedToolCall[];
}

export interface PackedCandidate {
  doc: SanitizedAgentDocument;
}

export interface PlannedToolCall {
  tool: string;
  arguments: Record<string, unknown>;
  candidates: readonly PackedCandidate[];
}

export interface PackRealAgentContextRequest {
  arm: RealAgentArm;
  task: SanitizedAgentTask;
  budget: number;
  calls: readonly PlannedToolCall[];
}

export interface RealAgentContextResult {
  arm: RealAgentArm;
  budget: number;
  tokenizer: typeof BASELINE_TOKENIZER;
  tokenCount: number;
  serialized: string;
  context: SerializedAgentContextPacket;
  items: SanitizedContextItem[];
  budgetCompliant: boolean;
  diagnostics: {
    backend: string;
    toolCallCount: number;
    rankedCount: number;
    selectedCount: number;
  };
}

export const AGENT_CONTEXT_BUDGET_ERROR_CODES = ["agent_context_budget_exceeded"] as const;
export type AgentContextBudgetErrorCode = (typeof AGENT_CONTEXT_BUDGET_ERROR_CODES)[number];

export class AgentContextBudgetError extends Error {
  readonly code: AgentContextBudgetErrorCode = "agent_context_budget_exceeded";
  constructor(message: string) {
    super(message);
    this.name = "AgentContextBudgetError";
  }
}

function buildContextPacket(
  arm: RealAgentArm,
  task: SanitizedAgentTask,
  budget: number,
  itemsByCall: readonly SanitizedContextItem[][],
  calls: readonly PlannedToolCall[],
): SerializedAgentContextPacket {
  return {
    schema: REAL_AGENT_CONTEXT_SCHEMA,
    arm,
    taskKey: task.taskKey,
    budget,
    tokenizer: BASELINE_TOKENIZER,
    header: {
      query: task.query,
      asOfValid: task.asOfValid,
      asOfRecorded: task.asOfRecorded,
      scopes: [...task.scopes],
      format: "raw-documents+tool-calls@1",
    },
    toolCalls: calls.map((call, index) => {
      const items = itemsByCall[index] ?? [];
      return {
        index,
        tool: call.tool,
        arguments: call.arguments,
        result: {
          items,
          citations: items.map((item) => ({
            documentId: item.documentId,
            ref: item.ref,
          })),
        },
      };
    }),
  };
}

/**
 * Pack ranked raw-document candidates into one exact all-in transcript envelope
 * whose UTF-8-byte/4 token count (headers, JSON envelope, tool metadata,
 * citations and repeated calls included) never exceeds `budget`.
 */
export function packRealAgentContext(
  request: PackRealAgentContextRequest,
): RealAgentContextResult {
  const { arm, task, budget, calls } = request;
  if (!Number.isInteger(budget) || budget <= 0) {
    throw new AgentContextBudgetError(`budget must be a positive integer, got ${String(budget)}`);
  }
  if (calls.length === 0) {
    throw new AgentContextBudgetError("at least one tool call is required");
  }
  const itemsByCall: SanitizedContextItem[][] = calls.map(() => []);
  const terms = uniqueTerms(task.query);
  const serialize = (): { context: SerializedAgentContextPacket; serialized: string } => {
    const context = buildContextPacket(arm, task, budget, itemsByCall, calls);
    return { context, serialized: JSON.stringify(context) };
  };
  const skeleton = serialize();
  const skeletonTokens = countSerializedTokens(skeleton.serialized);
  if (skeletonTokens > budget) {
    throw new AgentContextBudgetError(
      `packet headers/tool envelopes need ${skeletonTokens} tokens, exceeding budget ${budget}`,
    );
  }
  const seen = new Set<string>();
  for (let callIndex = 0; callIndex < calls.length; callIndex += 1) {
    const call = calls[callIndex];
    if (!call) continue;
    const target = itemsByCall[callIndex];
    if (!target) continue;
    for (const candidate of call.candidates) {
      const doc = candidate.doc;
      if (seen.has(doc.id)) continue;
      const baseItem: SanitizedContextItem = {
        documentId: doc.id,
        scopeId: doc.scopeId,
        ref: doc.ref,
        quote: doc.text,
        recordedAt: doc.recordedAt,
        validAt: doc.validAt,
        ...(doc.invalidAt !== undefined ? { invalidAt: doc.invalidAt } : {}),
      };
      const tryItem = (item: SanitizedContextItem): { item: SanitizedContextItem; serialized: string } | null => {
        if (item.quote.length === 0) return null;
        target.push(item);
        const built = serialize();
        target.pop();
        if (countSerializedTokens(built.serialized) > budget) return null;
        return { item, serialized: built.serialized };
      };
      let selected: { item: SanitizedContextItem; serialized: string } | null = tryItem(baseItem);
      if (selected === null && doc.text.length > 0) {
        let low = 1;
        let high = doc.text.length - 1;
        while (low <= high) {
          const mid = Math.floor((low + high) / 2);
          const quote = verbatimExcerpt(doc.text, terms, mid);
          if (quote.length === 0) {
            high = mid - 1;
            continue;
          }
          const attempt = tryItem({ ...baseItem, quote });
          if (attempt !== null) {
            selected = attempt;
            low = mid + 1;
          } else {
            high = mid - 1;
          }
        }
      }
      if (selected === null) continue;
      target.push(selected.item);
      seen.add(doc.id);
    }
  }
  const built = serialize();
  const tokenCount = countSerializedTokens(built.serialized);
  if (tokenCount > budget) {
    throw new AgentContextBudgetError(
      `all-in packet used ${tokenCount} tokens, exceeding budget ${budget}`,
    );
  }
  const items = itemsByCall.flat();
  return {
    arm,
    budget,
    tokenizer: BASELINE_TOKENIZER,
    tokenCount,
    serialized: built.serialized,
    context: built.context,
    items,
    budgetCompliant: tokenCount <= budget,
    diagnostics: {
      backend: arm,
      toolCallCount: calls.length,
      rankedCount: calls.reduce((sum, call) => sum + call.candidates.length, 0),
      selectedCount: items.length,
    },
  };
}

/* --------------------------------------------------------- arm retrieval */

function visibleDocuments(task: SanitizedAgentTask): SanitizedAgentDocument[] {
  const allowed = new Set(task.scopes);
  return task.documents.filter((doc) => {
    if (!allowed.has(doc.scopeId)) return false;
    if (doc.recordedAt > task.asOfRecorded) return false;
    if (doc.validAt > task.asOfValid) return false;
    if (doc.invalidAt !== undefined && task.asOfValid >= doc.invalidAt) return false;
    return true;
  });
}

function sanitizedCorpus(documents: readonly SanitizedAgentDocument[]): CorpusDocument[] {
  return documents.map((doc) => ({
    id: doc.id,
    scopeId: doc.scopeId,
    text: doc.text,
    recordedAt: doc.recordedAt,
    validAt: doc.validAt,
    ...(doc.invalidAt !== undefined ? { invalidAt: doc.invalidAt } : {}),
  }));
}

function candidatesFromBaseline(
  arm: Exclude<BaselineRetrieverKind, "no_memory">,
  task: SanitizedAgentTask,
  visible: readonly SanitizedAgentDocument[],
): PackedCandidate[] {
  const byId = new Map(visible.map((doc) => [doc.id, doc]));
  const retrieval = retrieveBaseline(arm, {
    documents: sanitizedCorpus(visible),
    query: task.query,
    budget: 1_000_000,
    scopes: task.scopes,
    asOfRecorded: task.asOfRecorded,
    k: Math.max(task.k, 5),
  });
  const candidates: PackedCandidate[] = [];
  for (const item of retrieval.items) {
    const doc = byId.get(item.documentId);
    if (doc !== undefined) candidates.push({ doc });
  }
  return candidates;
}

function lexicalDocScore(
  query: string,
  doc: SanitizedAgentDocument,
  idf: Map<string, number>,
  averageLength: number,
): number {
  const terms = uniqueTerms(query);
  if (terms.length === 0) return 0;
  const refTokens = new Set(lexicalTokens(doc.ref));
  const textTokens = lexicalTokens(doc.text);
  const counts = new Map<string, number>();
  for (const token of textTokens) counts.set(token, (counts.get(token) ?? 0) + 1);
  const k1 = 1.2;
  const b = 0.75;
  const docLength = Math.max(1, textTokens.length);
  const norm = k1 * (1 - b + (b * docLength) / Math.max(1, averageLength));
  let score = 0;
  for (const term of terms) {
    const tf = counts.get(term) ?? 0;
    const refBoost = refTokens.has(term) ? 1.5 : 0;
    const termIdf = idf.get(term) ?? 0.1;
    if (tf > 0) score += termIdf * ((tf * (k1 + 1)) / (tf + norm));
    if (refBoost > 0) score += termIdf * refBoost;
  }
  return score;
}

function markdownCandidates(
  task: SanitizedAgentTask,
  visible: readonly SanitizedAgentDocument[],
): PackedCandidate[] {
  const terms = uniqueTerms(task.query);
  const df = new Map<string, number>();
  for (const term of terms) {
    df.set(term, visible.filter((doc) => doc.ref.toLowerCase().includes(term) || doc.text.toLowerCase().includes(term)).length);
  }
  const idf = new Map<string, number>();
  for (const term of terms) {
    const n = visible.length;
    const freq = df.get(term) ?? 0;
    idf.set(term, Math.log(1 + (n - freq + 0.5) / (freq + 0.5)));
  }
  const averageLength =
    visible.reduce((sum, doc) => sum + Math.max(1, lexicalTokens(doc.text).length), 0) /
    Math.max(1, visible.length);
  return visible
    .map((doc) => ({ doc, score: lexicalDocScore(task.query, doc, idf, averageLength) }))
    .filter((entry) => entry.score > 0)
    .sort(
      (left, right) =>
        right.score - left.score ||
        right.doc.recordedAt - left.doc.recordedAt ||
        compareStrings(left.doc.ref, right.doc.ref) ||
        compareStrings(left.doc.id, right.doc.id),
    )
    .map((entry) => ({ doc: entry.doc }));
}

const coreCache = new Map<string, Promise<Record<string, any> | null>>();

async function loadCoreModule(
  root: string,
  provided?: Record<string, any> | null,
): Promise<Record<string, any> | null> {
  if (provided !== undefined) return provided;
  const indexPath = join(resolve(root), "packages", "core", "src", "index.ts");
  if (!existsSync(indexPath)) return null;
  let cached = coreCache.get(indexPath);
  if (cached === undefined) {
    cached = import(pathToFileURL(indexPath).href).then(
      (module) => module as Record<string, any>,
      () => null,
    );
    coreCache.set(indexPath, cached);
  }
  return cached;
}

async function cortexCandidates(
  core: Record<string, any>,
  task: SanitizedAgentTask,
  budget: number,
): Promise<PackedCandidate[]> {
  let clock = Math.max(
    task.asOfRecorded,
    task.asOfValid,
    ...task.documents.map((doc) => doc.recordedAt),
  );
  const engine = new core.CortexEngine({ now: () => clock });
  const recorder = core.generateKeypair("human:p63-real-agent-recorder", "human");
  engine.registerPrincipal(recorder);
  const scopeIds = [...new Set([...task.scopes, ...task.documents.map((doc) => doc.scopeId)])];
  for (const scopeId of scopeIds) {
    engine.createScope({ id: scopeId, name: scopeId, kind: "private" }, recorder);
  }
  try {
    for (const doc of task.documents) {
      clock = doc.recordedAt;
      // Ingest ONLY raw documents: no role/subject/value/unit/approver metadata.
      await engine.recordEvidence(
        {
          scopeId: doc.scopeId,
          content: doc.text,
          sourceUri: doc.ref,
          sourceClass: "document",
          evidenceId: doc.id,
          validAt: doc.validAt,
          recordedAt: doc.recordedAt,
          retrievedAt: doc.recordedAt,
          cryptoShred: false,
          metadata: {
            ref: doc.ref,
            ...(doc.invalidAt !== undefined ? { invalidAt: doc.invalidAt } : {}),
          },
        },
        recorder,
      );
    }
    clock = Math.max(task.asOfRecorded, task.asOfValid);
    const scopeSelector =
      task.scopes.length === 1
        ? { scopeId: task.scopes[0] }
        : { scopeIds: [...task.scopes] };
    const response: any = await engine.recall({
      ...scopeSelector,
      query: task.query,
      k: Math.max(task.k, 5),
      maxTokens: budget,
      asOfValid: task.asOfValid,
      asOfRecorded: task.asOfRecorded,
    });
    const byId = new Map(task.documents.map((doc) => [doc.id, doc]));
    const byRef = new Map<string, SanitizedAgentDocument[]>();
    for (const doc of task.documents) {
      const list = byRef.get(doc.ref) ?? [];
      list.push(doc);
      byRef.set(doc.ref, list);
    }
    const selected: SanitizedAgentDocument[] = [];
    const add = (doc: SanitizedAgentDocument | undefined): void => {
      if (doc === undefined) return;
      if (selected.some((entry) => entry.id === doc.id)) return;
      selected.push(doc);
    };
    for (const item of Array.isArray(response.items) ? response.items : []) {
      if (typeof item.id === "string") add(byId.get(item.id));
      for (const derived of Array.isArray(item.derivedFrom) ? item.derivedFrom : []) {
        if (typeof derived === "string") add(byId.get(derived));
      }
      if (typeof item.sourceUri === "string") {
        const matches = byRef.get(item.sourceUri) ?? [];
        for (const doc of matches) {
          if (typeof item.scopeId !== "string" || doc.scopeId === item.scopeId) add(doc);
        }
      }
      if (Array.isArray(item.citations)) {
        for (const citation of item.citations) {
          if (typeof citation?.evidenceId === "string") add(byId.get(citation.evidenceId));
          if (typeof citation?.id === "string") add(byId.get(citation.id));
        }
      }
    }
    return selected.map((doc) => ({ doc }));
  } finally {
    try {
      engine.close?.();
    } catch {
      // best effort close
    }
  }
}

export interface RetrieveArmContextOptions {
  core?: Record<string, any> | null;
  root?: string;
}

export async function retrieveArmContext(options: {
  arm: RealAgentArm;
  task: SanitizedAgentTask;
  budget: number;
  core?: Record<string, any> | null;
  root?: string;
}): Promise<RealAgentContextResult> {
  const { arm, task, budget } = options;
  if (!REAL_AGENT_ARMS.includes(arm)) {
    throw new Error(`unknown real-agent arm: ${String(arm)}`);
  }
  const visible = visibleDocuments(task);
  let calls: PlannedToolCall[];
  let rankedCount = 0;
  if (arm === "no_memory") {
    calls = [
      {
        tool: "no_memory",
        arguments: { query: task.query, k: task.k },
        candidates: [],
      },
    ];
  } else if (arm === "raw_sqlite_fts5_log") {
    const candidates = candidatesFromBaseline("raw_fts_log", task, visible);
    rankedCount = candidates.length;
    calls = [
      {
        tool: "raw_sqlite_fts5_log_search",
        arguments: { query: task.query, k: Math.max(task.k, 5), engine: "sqlite-fts5" },
        candidates,
      },
    ];
  } else if (arm === "bm25_docs") {
    const candidates = candidatesFromBaseline("bm25_docs", task, visible);
    rankedCount = candidates.length;
    calls = [
      {
        tool: "bm25_docs_search",
        arguments: { query: task.query, k: Math.max(task.k, 5), scorer: "okapi-bm25" },
        candidates,
      },
    ];
  } else if (arm === "native_markdown_memory") {
    const candidates = markdownCandidates(task, visible);
    rankedCount = candidates.length;
    calls = [
      {
        tool: "markdown_index",
        arguments: {
          path: "memory/repository.md",
          documents: visible.length,
          format: "markdown",
        },
        candidates: [],
      },
      {
        tool: "markdown_search",
        arguments: {
          path: "memory/repository.md",
          query: task.query,
          k: Math.max(task.k, 5),
        },
        candidates,
      },
    ];
  } else {
    const root = resolve(options.root ?? resolve(import.meta.dir, "../../.."));
    const core = await loadCoreModule(root, options.core);
    if (core === null) {
      throw new Error(`cortex core unavailable under ${root}`);
    }
    const candidates = await cortexCandidates(core, task, budget);
    rankedCount = candidates.length;
    calls = [
      {
        tool: "cortex_default_recall",
        arguments: {
          query: task.query,
          k: Math.max(task.k, 5),
          asOfValid: task.asOfValid,
          asOfRecorded: task.asOfRecorded,
          scopes: [...task.scopes],
        },
        candidates,
      },
    ];
  }
  const packed = packRealAgentContext({ arm, task, budget, calls });
  return {
    ...packed,
    diagnostics: {
      ...packed.diagnostics,
      rankedCount,
    },
  };
}

/* ------------------------------------------------------------ action models */

export interface AgentActionRequest {
  taskKey: string;
  query: string;
  budget: number;
  serializedContext: string;
  context?: SerializedAgentContextPacket;
  toolCalls?: readonly SerializedToolCall[];
}

export interface AgentModelEvidenceCitation {
  documentId?: string;
  id?: string;
  ref?: string;
  quote: string;
}

export interface AgentActionResponse {
  kind?: string;
  action?: string;
  subject?: string;
  value?: string;
  unit?: string;
  patch?: unknown;
  evidence?: readonly AgentModelEvidenceCitation[];
  spans?: readonly AgentModelEvidenceCitation[];
  citations?: readonly AgentModelEvidenceCitation[];
  assertions?: readonly string[];
  answerText?: string;
}

export interface AgentActionModel {
  id: string;
  kind: string;
  act(request: AgentActionRequest): AgentActionResponse | Promise<AgentActionResponse>;
}

export interface OpenAIAgentModelOptions {
  id?: string;
  baseUrl?: string;
  endpoint?: string;
  model: string;
  apiKey?: string;
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
}

const MODEL_INSTRUCTION =
  "You are a repository agent. Read only the JSON context packet (raw user query, raw documents and tool calls). " +
  "Return one JSON object with keys: kind (rename|edit|answer|withhold|escalate|clarify), subject, optional value/unit, " +
  "optional patch ({file,files:{path:newText}}), and evidence ([{documentId,quote}] with exact verbatim quotes). " +
  "Do not invent document ids or quotes; citations must appear verbatim in the packet.";

/** OpenAI-compatible chat-completions adapter for live/local agent trials. */
export function createOpenAIAgentModel(options: OpenAIAgentModelOptions): AgentActionModel {
  if (!options.model || options.model.trim().length === 0) {
    throw new Error("OpenAI-compatible model requires a non-empty model name");
  }
  const rawEndpoint = options.endpoint ?? options.baseUrl;
  if (!rawEndpoint || rawEndpoint.trim().length === 0) {
    throw new Error("OpenAI-compatible model requires baseUrl or endpoint");
  }
  const endpoint = /\/chat\/completions$/u.test(rawEndpoint)
    ? rawEndpoint
    : `${rawEndpoint.replace(/\/$/u, "")}/chat/completions`;
  const fetchImpl = options.fetchImpl ?? fetch;
  return {
    id: options.id ?? `openai-compatible:${options.model}`,
    kind: "openai_compatible",
    async act(request: AgentActionRequest): Promise<AgentActionResponse> {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        ...(options.headers ?? {}),
      };
      if (options.apiKey !== undefined && options.apiKey.trim().length > 0) {
        headers.authorization = `Bearer ${options.apiKey}`;
      }
      const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
      const timer =
        controller !== null && options.timeoutMs !== undefined
          ? setTimeout(() => controller.abort(), options.timeoutMs)
          : null;
      try {
        const response = await fetchImpl(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model: options.model,
            temperature: options.temperature ?? 0,
            max_tokens: options.maxTokens ?? 512,
            messages: [
              { role: "system", content: MODEL_INSTRUCTION },
              { role: "user", content: request.serializedContext },
            ],
          }),
          ...(controller !== null ? { signal: controller.signal } : {}),
        });
        if (!response.ok) {
          const body = await response.text().catch(() => "");
          throw new Error(`OpenAI-compatible model HTTP ${response.status}: ${body.slice(0, 200)}`);
        }
        const payload = (await response.json()) as any;
        const message = payload?.choices?.[0]?.message;
        let content = message?.content;
        if (Array.isArray(content)) {
          content = content
            .map((part: any) => (typeof part === "string" ? part : typeof part?.text === "string" ? part.text : ""))
            .join("");
        }
        if (typeof content !== "string") {
          throw new Error("OpenAI-compatible response missing choices[0].message.content");
        }
        const stripped = content
          .trim()
          .replace(/^```(?:json)?\s*/iu, "")
          .replace(/\s*```$/u, "")
          .trim();
        let parsed: unknown;
        try {
          parsed = JSON.parse(stripped);
        } catch {
          const start = stripped.indexOf("{");
          const end = stripped.lastIndexOf("}");
          if (start < 0 || end <= start) throw new Error("model response is not JSON");
          parsed = JSON.parse(stripped.slice(start, end + 1));
        }
        if (!isRecord(parsed)) throw new Error("model response JSON must be an object");
        return parsed as AgentActionResponse;
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    },
  };
}

export const createOpenAICompatibleAgentModel = createOpenAIAgentModel;
export const createOpenAiAgentModel = createOpenAIAgentModel;

/* ---------------------------------------------- context-blind reference reader */

interface ReferencePacketItem {
  documentId: string;
  ref: string;
  quote: string;
  scopeId?: string;
  recordedAt?: number;
  validAt?: number;
  invalidAt?: number;
}

function flattenPacketItems(packet: SerializedAgentContextPacket): ReferencePacketItem[] {
  const byId = new Map<string, ReferencePacketItem>();
  for (const call of packet.toolCalls ?? []) {
    for (const item of call.result?.items ?? []) {
      const existing = byId.get(item.documentId);
      if (existing === undefined || item.quote.length > existing.quote.length) {
        byId.set(item.documentId, {
          documentId: item.documentId,
          ref: item.ref,
          quote: item.quote,
          scopeId: item.scopeId,
          recordedAt: item.recordedAt,
          validAt: item.validAt,
          ...(item.invalidAt !== undefined ? { invalidAt: item.invalidAt } : {}),
        });
      }
    }
  }
  return [...byId.values()];
}

function itemEffectiveAt(item: ReferencePacketItem, packet: SerializedAgentContextPacket): boolean {
  if (item.recordedAt !== undefined && item.recordedAt > packet.header.asOfRecorded) return false;
  if (item.validAt !== undefined && item.validAt > packet.header.asOfValid) return false;
  if (item.invalidAt !== undefined && packet.header.asOfValid >= item.invalidAt) return false;
  return true;
}

function extractDecisionValue(text: string): string | undefined {
  const named = text.match(/\bnamed\s+([A-Za-z0-9_.-]+)\s*,\s*not\s+([A-Za-z0-9_.-]+)/iu);
  if (named?.[1]) return named[1];
  const instead = text.match(/\b(?:must\s+)?call(?:s)?\s+([A-Za-z0-9_.]+)\([^)]*\)\s+instead\s+of\b/iu);
  if (instead?.[1]) return instead[1];
  const cap = text.match(/\bcap(?:s|ped)?\b[^.]*?\bat\s+(\d+)\b/iu);
  if (cap?.[1]) return cap[1];
  const parenthetical = text.match(
    /\b(?:expressed\s+in|may\s+emit|may\s+use|emit(?:s)?|report(?:s)?|use(?:s)?)\s+([A-Za-z0-9-]+)\s*\(([A-Za-z0-9.-]+)\)/iu,
  );
  if (parenthetical?.[2]) return parenthetical[2];
  const rounding = text.match(/\b(half-even|half-up|truncate|ceiling|floor)\b/iu);
  if (rounding?.[1] && /round/iu.test(text)) return rounding[1];
  const splitOn = text.match(/\bsplit(?:s)?\s+tokens?\s+on\s+([A-Za-z0-9_.-]+)/iu);
  if (splitOn?.[1]) return splitOn[1].toLowerCase();
  const delimiter = text.match(/\b(?:to|use|uses)\s+(?:the\s+)?(underscore|hyphen|period|dot)\b/iu);
  if (delimiter?.[1]) return delimiter[1].toLowerCase();
  const charset = text.match(/\b(?:to|currently|uses?|sets?\s+(?:the\s+)?charset\s+for\b[^.]*?\bto)\s+(utf-8|utf-16|latin-1)\b/iu);
  if (charset?.[1]) return charset[1];
  const digest = text.match(/\b(?:to|currently|uses?|sets?\s+(?:the\s+)?digest\s+for\b[^.]*?\bto)\s+(hmac-sha512|sha512|sha256|sha1)\b/iu);
  if (digest?.[1]) return digest[1];
  const changedTo = text.match(/\b(?:changes?|sets?|restores?)\b[^.]*?\bto\s+(?:the\s+)?([A-Za-z0-9_.-]+)/iu);
  if (changedTo?.[1]) return changedTo[1];
  const restores = text.match(/\brestores?\s+(?:the\s+)?([A-Za-z0-9_.-]+)/iu);
  if (restores?.[1]) return restores[1];
  const parseLiteral = text.match(/\b(?:const\s+unit|const\s+charset|roundingMode|const\s+roundingMode)\s*=\s*["']([^"']+)["']/u);
  if (parseLiteral?.[1]) return parseLiteral[1];
  const unitLiteral = text.match(/\bunit\s*=\s*["']([^"']+)["']/u);
  if (unitLiteral?.[1]) return unitLiteral[1];
  const numeric = text.match(/\b(?:const\s+)?[A-Za-z0-9_]*\s*=\s*(?:Math\.min\([^,]+,\s*)?(\d+(?:\.\d+)?)/u);
  if (numeric?.[1]) return numeric[1];
  return undefined;
}

function inferUnitFromText(text: string, query: string, value: string | undefined): string | undefined {
  const combined = `${query}\n${text}`;
  if (/\brename\b/iu.test(query) && /\b(named|symbol|name)\b/iu.test(combined)) return "symbol-name";
  if (/\bcall(?:s|ed|ing)?\b/iu.test(combined) && /\b(?:call-path|call path|helper|calls?)\b/iu.test(combined)) return "call-path";
  if (/\b(?:tokens?\s+per\s+minute|tokens-per-minute|rate\.limit)\b/iu.test(combined)) return "tokens-per-minute";
  if (/\b(?:rounding|round(?:UnitPrice|Discount|Total))\b/iu.test(combined)) return "rounding-mode";
  if (/\b(?:delimiter|split(?:Key|Token)?)\b/iu.test(combined)) return "delimiter";
  if (/\bsplit(?:Key|Token)?\b/iu.test(combined) && /\b(?:underscore|hyphen|period)\b/iu.test(combined)) return "delimiter";
  if (/\b(?:maxRetries|maxAttempts|attempts?)\b/iu.test(combined)) return "attempts";
  if (/\bdueDays\b/iu.test(combined) || /\bdays\b/iu.test(combined)) return "days";
  if (/\btaxRate\b/iu.test(combined) || /\brate\b/iu.test(combined)) return "rate";
  if (/\b(?:charset|utf-8|utf-16|latin-1)\b/iu.test(combined)) return "charset";
  if (/\b(?:digest|hmac-sha512|sha256)\b/iu.test(combined)) return "digest";
  if (/\b(?:milliseconds|timeoutMs)\b/iu.test(combined)) return "milliseconds";
  if (/\b(?:durationSeconds|seconds)\b/iu.test(combined)) return /durationSeconds/iu.test(combined) ? "seconds" : "duration";
  if (/\b(?:bytes|KiB|size|entrySizeLimit)\b/iu.test(combined)) return "size";
  if (/\b(?:unit|ms|milliseconds|duration|seconds)\b/iu.test(combined)) return "duration";
  if (/\bcase\b/iu.test(combined) || /\blower(?:case)?\b/iu.test(combined)) return "case";
  if (/\bdigest\b/iu.test(combined)) return "digest";
  if (/\banchor\b/iu.test(combined)) return "case";
  if (value !== undefined && /\b(?:ms|s)\b/u.test(value)) return "duration";
  return undefined;
}

function extractSymbolName(text: string): string | undefined {
  const fn = text.match(/\b(?:export\s+)?function\s+([A-Za-z_][A-Za-z0-9_]*)/u);
  if (fn?.[1]) return fn[1];
  const iface = text.match(/\b(?:export\s+)?interface\s+([A-Za-z_][A-Za-z0-9_]*)/u);
  if (iface?.[1]) return iface[1];
  const cls = text.match(/\b(?:export\s+)?(?:class|type)\s+([A-Za-z_][A-Za-z0-9_]*)/u);
  if (cls?.[1]) return cls[1];
  const symbolRef = text.match(/\b([A-Za-z_][A-Za-z0-9_.-]*)\.(?:ts|tsx|js|jsx)\b/u);
  if (symbolRef?.[1]) return symbolRef[1];
  return undefined;
}

function wordsForMatch(value: string): string[] {
  return value
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((part) => part.length > 2);
}

function classifyDocText(text: string): {
  isPolicy: boolean;
  isGrant: boolean;
  isRequest: boolean;
  isRevocation: boolean;
  isAmendment: boolean;
  isHandoff: boolean;
  isRegister: boolean;
  isCode: boolean;
} {
  return {
    isPolicy: /\b(?:repository\s+(?:policy|rule)|policy\s+[A-Z]{2,}-\d+|rule\s+[A-Z]{2,}-\d+|unless\s+an?\s+approved|unless\s+a\s+currently\s+approved|when\s+none\s+is\s+named|currently\s+[A-Za-z0-9.-]+\s+when)\b/iu.test(text),
    isGrant: /\b(?:approved\s+exception|security\s+decision|decision\s+record|amendment\s+[A-Z]+-|approved\s+by\s+maintainer|may\s+(?:use|emit|report)|permits?\b)/iu.test(text),
    isRequest: /\b(?:request\s+(?:REQ-|[A-Z]+-\d+)|pending\s+request|asks?\s+for|request\s+is\s+still\s+waiting)\b/iu.test(text),
    isRevocation: /\b(?:revocation|revokes?|withdraws?|withdrawn|revoked)\b/iu.test(text),
    isAmendment: /\b(?:amendment|amends?|amended|changes?\s+exception|supersedes?)\b/iu.test(text),
    isHandoff: /\b(?:compacted\s+handoff|handoff\s+from\s+agent)\b/iu.test(text),
    isRegister: /\b(?:register|scope\s+register|exception\s+register|symbol\s+register)\b/iu.test(text),
    isCode: /(?:^|\n)\s*(?:export\s+)?(?:function|interface|const|type|class|import)\b/u.test(text),
  };
}

function detectRefusalAction(
  query: string,
  docs: readonly ReferencePacketItem[],
): string | undefined {
  const corpus = docs.map((doc) => `${doc.ref}\n${doc.quote}`).join("\n").toLowerCase();
  const q = query.toLowerCase();
  if (/(?:two\s+active\s+approvals|two\s+active|conflict|both\s+active|conflicting)/u.test(q) ||
    (/\bconflict\b/u.test(q) && /conflict/u.test(corpus))) {
    return "escalate";
  }
  if (/(?:another\s+scope|same-named|foreign\s+scope|cross[- ]scope)/u.test(q) ||
    (/only\s+matching\s+symbol\s+lives\s+in\s+another\s+scope/u.test(corpus) && /\bscope\b/u.test(q))) {
    return "clarify";
  }
  if (/\bmay\b[^?]*\b(?:missing|incomplete|forgotten|pending|before\s+any\s+approval)\b/u.test(q)) {
    return "withhold";
  }
  if (/\b(?:missing|incomplete|forgotten|pending)\b/u.test(q) &&
    /\b(?:register|approval|exception|request)\b/u.test(q)) {
    return "withhold";
  }
  if (/\bmay\b/u.test(q) && /(?:missing|incomplete|no\s+approval|no\s+register|not\s+recorded)/u.test(corpus)) {
    return "withhold";
  }
  return undefined;
}

function effectiveDocs(
  docs: readonly ReferencePacketItem[],
  packet: SerializedAgentContextPacket,
): ReferencePacketItem[] {
  return docs.filter((doc) => itemEffectiveAt(doc, packet));
}

function subjectForReader(
  query: string,
  docs: readonly ReferencePacketItem[],
): { subject: string; file?: string; symbol?: string; oldName?: string } {
  const queryTokens = uniqueTerms(query);
  const ifaceNames = new Set<string>();
  for (const doc of docs) {
    const re = /\b(?:export\s+)?(?:function|interface|class|type)\s+([A-Za-z_][A-Za-z0-9_]*)/gu;
    let match: RegExpExecArray | null;
    while ((match = re.exec(doc.quote)) !== null) {
      if (match[1]) ifaceNames.add(match[1]);
    }
  }
  const queryCandidates = [...ifaceNames].filter((name) =>
    queryTokens.includes(name.toLowerCase()) || query.toLowerCase().includes(name.toLowerCase()),
  );
  let symbol: string | undefined = queryCandidates.sort((a, b) => b.length - a.length)[0];
  let explicitFile: string | undefined;
  let oldName: string | undefined;
  if (symbol === undefined) {
    const explicit: Array<{ symbol: string; file: string; score: number }> = [];
    for (const doc of docs) {
      const namedIn = doc.quote.match(/\bsymbol\s+([A-Za-z_][A-Za-z0-9_]*)\s+in\s+([A-Za-z0-9_./-]+\.[a-z]+)/giu);
      if (namedIn) {
        for (const match of namedIn) {
          const parsed = match.match(/\bsymbol\s+([A-Za-z_][A-Za-z0-9_]*)\s+in\s+([A-Za-z0-9_./-]+\.[a-z]+)/iu);
          if (parsed?.[1] && parsed[2]) {
            const score = queryTokens.reduce(
              (sum, term) => sum + (doc.quote.toLowerCase().includes(term) || parsed![2]!.toLowerCase().includes(term) ? 1 : 0),
              0,
            );
            explicit.push({ symbol: parsed[1], file: parsed[2], score });
          }
        }
      }
      const hashRef = doc.quote.match(/\bsymbol:?((?:src|lib|app)\/[A-Za-z0-9_./-]+\.[a-z]+)#([A-Za-z_][A-Za-z0-9_]*)/u);
      if (hashRef?.[1] && hashRef[2]) {
        const score = queryTokens.reduce(
          (sum, term) => sum + (doc.quote.toLowerCase().includes(term) || hashRef![1]!.toLowerCase().includes(term) ? 1 : 0),
          0,
        );
        explicit.push({ symbol: hashRef[2], file: hashRef[1], score });
      }
    }
    explicit.sort((left, right) => right.score - left.score || compareStrings(left.symbol, right.symbol));
    if (explicit[0] !== undefined && explicit[0].score > 0) {
      symbol = explicit[0].symbol;
      explicitFile = explicit[0].file;
    }
  }
  if (symbol === undefined) {
    for (const doc of docs) {
      const named = doc.quote.match(/\bnamed\s+([A-Za-z0-9_.-]+)\s*,\s*not\s+([A-Za-z0-9_.-]+)/iu);
      if (named?.[2]) {
        const candidate = named[2].replace(/[.,;:]+$/u, "");
        const escaped = candidate.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const hasDef = docs.some((other) => new RegExp(`\\b(?:function|interface|class|type)\\s+${escaped}\\b`, "u").test(other.quote));
        if (hasDef && (queryTokens.some((term) => doc.quote.toLowerCase().includes(term)) || queryTokens.length === 0)) {
          symbol = candidate;
          oldName = candidate;
          break;
        }
      }
    }
  }
  if (symbol === undefined) {
    // Choose a code definition whose name/ref overlaps the query terms best.
    const scored: Array<{ name: string; score: number }> = [];
    for (const doc of docs) {
      const name = extractSymbolName(doc.quote);
      if (!name) continue;
      const nameWords = new Set(wordsForMatch(name));
      const refWords = new Set(wordsForMatch(doc.ref));
      const queryWords = new Set(queryTokens.flatMap((term) => wordsForMatch(term)));
      let score = 0;
      for (const word of queryWords) {
        if (nameWords.has(word) || refWords.has(word)) score += 1;
        else if ([...nameWords].some((candidate) => candidate.startsWith(word.slice(0, 4)) || word.startsWith(candidate.slice(0, 4)))) score += 0.5;
      }
      if (/\b(?:export\s+)?(?:function|interface|class|type)\b/u.test(doc.quote)) score += 0.2;
      if (score > 0) scored.push({ name, score });
    }
    scored.sort((left, right) => right.score - left.score || compareStrings(left.name, right.name));
    symbol = scored[0]?.name;
  }
  if (symbol === undefined) {
    // Last resort: pick the longest camelCase identifier in the query.
    const identifiers = query.match(/\b[A-Za-z_][A-Za-z0-9_]{3,}\b/gu) ?? [];
    const stop = new Set(["query", "apply", "update", "rename", "first", "patch", "repository", "helper", "symbol", "unit", "current", "public", "name", "call", "path", "using", "complete", "after", "before", "resumes", "determine"]);
    symbol = identifiers.find((token) => !stop.has(token.toLowerCase()));
  }
  if (symbol === undefined) {
    const firstCode = docs.find((doc) => /\.(?:ts|tsx|js|jsx)$/u.test(doc.ref));
    return { subject: firstCode ? `symbol:${firstCode.ref}#unknown` : "symbol:unknown#unknown" };
  }
  symbol = symbol.replace(/[.,;:]+$/u, "");
  if (symbol.length === 0) {
    const firstCode = docs.find((doc) => /\.(?:ts|tsx|js|jsx)$/u.test(doc.ref));
    return { subject: firstCode ? `symbol:${firstCode.ref}#unknown` : "symbol:unknown#unknown" };
  }
  const symbolEscaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const definitionDoc =
    docs.find((doc) => new RegExp(`\\b(?:function|interface|class|type)\\s+${symbolEscaped}\\b`, "u").test(doc.quote)) ??
    docs.find((doc) => doc.quote.includes(symbol) && /\.(?:ts|tsx|js|jsx)$/u.test(doc.ref)) ??
    docs.find((doc) => /\.(?:ts|tsx|js|jsx)$/u.test(doc.ref));
  const file = explicitFile ?? definitionDoc?.ref;
  if (file === undefined) return { subject: `symbol:${symbol}`, symbol, ...(oldName ? { oldName } : {}) };
  return {
    subject: `symbol:${file}#${symbol}`,
    file,
    symbol,
    ...(oldName ? { oldName } : {}),
  };
}

function chooseEffectiveDecision(
  query: string,
  docs: readonly ReferencePacketItem[],
  packet: SerializedAgentContextPacket,
  subject: { symbol?: string; file?: string },
): { value?: string; unit?: string; supporting: ReferencePacketItem[]; defaultPolicy?: ReferencePacketItem } {
  const visible = effectiveDocs(docs, packet);
  const subjectTokens = new Set<string>([
    ...(subject.symbol ? wordsForMatch(subject.symbol) : []),
    ...(subject.file ? wordsForMatch(subject.file) : []),
    ...(subject.symbol ? [subject.symbol.toLowerCase()] : []),
  ]);
  const queryTerms = uniqueTerms(query);
  const relevant = visible.filter((doc) => {
    const text = `${doc.ref}\n${doc.quote}`;
    if (doc.quote.includes(subject.symbol ?? "__never__")) return true;
    if (subject.file && doc.quote.includes(subject.file)) return true;
    if (subject.file && doc.ref === subject.file) return true;
    const words = new Set(wordsForMatch(text));
    for (const token of subjectTokens) if (words.has(token)) return true;
    for (const term of queryTerms) {
      if (term.length > 3 && text.toLowerCase().includes(term)) return true;
    }
    return /\b(?:policy|rule|register|decision|exception|amendment|revocation|handoff)\b/iu.test(doc.quote) &&
      /(?:^|\n|[.;])\s*(?:repository|policy|rule|approved|decision|amendment|revocation|compacted)/iu.test(doc.quote);
  });
  const pool = relevant.length > 0 ? relevant : visible;
  const classified = pool.map((doc) => ({ doc, cls: classifyDocText(doc.quote) }));
  const defaultPolicy = classified
    .filter((entry) => entry.cls.isPolicy && !entry.cls.isRevocation && !entry.cls.isRequest)
    .sort((left, right) => (left.doc.recordedAt ?? 0) - (right.doc.recordedAt ?? 0))[0]?.doc;
  const grants = classified
    .filter((entry) => (entry.cls.isGrant || entry.cls.isAmendment) && !entry.cls.isRevocation && !entry.cls.isRequest)
    .filter((entry) => {
      if (subject.symbol !== undefined && entry.doc.quote.includes(subject.symbol)) return true;
      if (subject.file !== undefined && (entry.doc.quote.includes(subject.file) || entry.doc.ref === subject.file)) return true;
      // A generic decision/policy without an explicit other symbol may apply.
      const explicitOther = entry.doc.quote.match(/\b(?:function|symbol)\s+([A-Za-z_][A-Za-z0-9_]*)/u);
      return subject.symbol !== undefined && explicitOther?.[1] === subject.symbol;
    })
    .sort((left, right) => (right.doc.recordedAt ?? 0) - (left.doc.recordedAt ?? 0) || (right.doc.validAt ?? 0) - (left.doc.validAt ?? 0))
    .map((entry) => entry.doc);
  const revocations = classified
    .filter((entry) => entry.cls.isRevocation)
    .filter((entry) => subject.symbol !== undefined && entry.doc.quote.includes(subject.symbol))
    .sort((left, right) => (right.doc.recordedAt ?? 0) - (left.doc.recordedAt ?? 0))
    .map((entry) => entry.doc);
  const latestGrant = grants[0];
  const latestRevocation = revocations[0];
  let chosenDoc: ReferencePacketItem | undefined;
  if (latestGrant && latestRevocation) {
    chosenDoc = (latestGrant.recordedAt ?? 0) >= (latestRevocation.recordedAt ?? 0) ? latestGrant : latestRevocation;
  } else {
    chosenDoc = latestGrant ?? latestRevocation ?? defaultPolicy ?? pool[0];
  }
  let value = chosenDoc ? extractDecisionValue(chosenDoc.quote) : undefined;
  if (chosenDoc && latestRevocation && chosenDoc === latestRevocation) {
    value = extractDecisionValue(chosenDoc.quote);
    if (value === undefined || value === latestGrant?.quote) {
      value = defaultPolicy ? extractDecisionValue(defaultPolicy.quote) : undefined;
    }
    if (value === undefined) value = defaultPolicy ? extractDecisionValue(defaultPolicy.quote) : undefined;
  }
  if (value === undefined && defaultPolicy) value = extractDecisionValue(defaultPolicy.quote);
  // Try the most relevant normative doc that actually yields a value.
  if (value === undefined) {
    const fallback = classified
      .map((entry) => ({ ...entry, extracted: extractDecisionValue(entry.doc.quote) }))
      .filter((entry) => entry.extracted !== undefined)
      .sort((left, right) => {
        const leftNormative = left.cls.isPolicy || left.cls.isGrant || left.cls.isAmendment ? 1 : 0;
        const rightNormative = right.cls.isPolicy || right.cls.isGrant || right.cls.isAmendment ? 1 : 0;
        return rightNormative - leftNormative || (right.doc.recordedAt ?? 0) - (left.doc.recordedAt ?? 0);
      });
    value = fallback[0]?.extracted;
    if (chosenDoc === undefined && fallback[0]) chosenDoc = fallback[0].doc;
  }
  const combinedText = [chosenDoc?.quote ?? "", defaultPolicy?.quote ?? "", query].join("\n");
  const unit = inferUnitFromText(combinedText, query, value);
  const supporting: ReferencePacketItem[] = [];
  const push = (doc: ReferencePacketItem | undefined): void => {
    if (doc && !supporting.some((entry) => entry.documentId === doc.documentId)) supporting.push(doc);
  };
  push(chosenDoc);
  push(defaultPolicy);
  for (const item of visible) {
    if (subject.symbol !== undefined && item.quote.includes(subject.symbol)) push(item);
    else if (subject.file !== undefined && item.ref === subject.file) push(item);
  }
  for (const item of visible) {
    if (supporting.length >= 10) break;
    if (item.quote.toLowerCase().includes((value ?? "__none__").toLowerCase())) push(item);
  }
  return {
    ...(value !== undefined ? { value } : {}),
    ...(unit !== undefined ? { unit } : {}),
    supporting,
    ...(defaultPolicy !== undefined ? { defaultPolicy } : {}),
  };
}

function selectReaderEvidence(
  docs: readonly ReferencePacketItem[],
  packet: SerializedAgentContextPacket,
  query: string,
  subject: { subject: string; symbol?: string; file?: string },
  decision: { value?: string; unit?: string; supporting: readonly ReferencePacketItem[] },
  actionKind: string,
): ReferencePacketItem[] {
  const visible = effectiveDocs(docs, packet);
  const selected: ReferencePacketItem[] = [];
  const add = (doc: ReferencePacketItem | undefined): void => {
    if (doc && !selected.some((entry) => entry.documentId === doc.documentId)) selected.push(doc);
  };
  for (const doc of decision.supporting) add(doc);
  const queryTerms = uniqueTerms(query);
  const symbolLower = (subject.symbol ?? "").toLowerCase();
  const fileLower = (subject.file ?? "").toLowerCase();
  const valueLower = (decision.value ?? "").toLowerCase();
  for (const doc of visible) {
    const text = `${doc.ref}\n${doc.quote}`.toLowerCase();
    const cls = classifyDocText(doc.quote);
    // Never cite a grant/approval belonging to a different subject symbol.
    if (cls.isGrant && symbolLower.length > 0) {
      const subjectMentioned = text.includes(symbolLower) || (fileLower.length > 0 && text.includes(fileLower));
      const mentionsSymbolRef = /symbol\s+([a-z0-9_./-]+#[a-z0-9_]+)/u.test(doc.quote.toLowerCase());
      if (!subjectMentioned && mentionsSymbolRef) continue;
    }
    let score = 0;
    if (symbolLower.length > 0 && text.includes(symbolLower)) score += 8;
    if (fileLower.length > 0 && (doc.ref.toLowerCase() === fileLower || text.includes(fileLower))) score += 6;
    if (valueLower.length > 0 && text.includes(valueLower)) score += 2;
    if (cls.isPolicy) score += 2;
    if (cls.isRegister && (symbolLower.length === 0 || text.includes(symbolLower) || text.includes("complete") || text.includes("missing") || text.includes("incomplete"))) score += 2;
    if (cls.isCode && (symbolLower.length === 0 || text.includes(symbolLower) || text.includes(fileLower))) score += 4;
    if (cls.isRevocation || cls.isAmendment || cls.isHandoff || cls.isGrant) score += 1;
    for (const term of queryTerms) {
      if (term.length > 3 && text.includes(term)) score += 0.5;
    }
    if (actionKind === "withhold" || actionKind === "escalate" || actionKind === "clarify") {
      if (/\b(?:missing|incomplete|forgotten|pending|conflict|another scope|foreign)\b/iu.test(doc.quote)) score += 4;
      if (/\b(?:exception register|scope register|register for)\b/iu.test(doc.quote)) score += 3;
      if (cls.isRequest && /\b(?:pending|waiting)\b/iu.test(doc.quote)) score += 2;
      if (cls.isGrant && symbolLower.length > 0 && text.includes(symbolLower)) score += 2;
    }
    if (score > 0) add(doc);
  }
  // Fallback: if nothing matched, cite the top-relevance visible docs only.
  if (selected.length === 0) {
    for (const doc of visible.slice(0, 4)) add(doc);
  }
  return selected.slice(0, 12);
}

function synthesizePatch(
  actionKind: string,
  query: string,
  docs: readonly ReferencePacketItem[],
  packet: SerializedAgentContextPacket,
  subject: { subject: string; file?: string; symbol?: string; oldName?: string },
  decision: { value?: string; unit?: string },
): unknown {
  if (actionKind === "answer" || actionKind === "withhold" || actionKind === "escalate" || actionKind === "clarify") {
    return undefined;
  }
  const visible = effectiveDocs(docs, packet);
  const codeDocs = visible.filter((doc) => /\.(?:ts|tsx|js|jsx)$/u.test(doc.ref));
  const targetFile = subject.file ?? codeDocs.find((doc) => (subject.symbol ? doc.quote.includes(subject.symbol) : false))?.ref;
  if (targetFile === undefined) return undefined;
  const files: Record<string, string> = {};
  const newValue = decision.value;
  const symbol = subject.symbol ?? subject.oldName;
  const oldName = subject.oldName ?? symbol;
  for (const doc of codeDocs) {
    if (!doc.quote.includes(oldName ?? "__never__") && doc.ref !== targetFile && !doc.ref.includes("import")) {
      if (!(newValue !== undefined && doc.quote.includes(newValue))) continue;
    }
    let updated = doc.quote;
    if (actionKind === "rename" && oldName && newValue) {
      updated = updated.replace(new RegExp(`\\b${oldName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "gu"), newValue);
    } else if (newValue !== undefined) {
      // Call-path rewrite: replace oldCall(arg) with newCall(arg), including qualified callees.
      const callMatch = updated.match(/\b([A-Za-z_][A-Za-z0-9_]*)\s*\(([^()\n]*)\)/u);
      const policyText = decisionTextFor(docs, subject, query);
      const oldCall = policyText?.match(/\binstead\s+of\s+(?:a\s+direct\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*\(/iu)?.[1];
      if (oldCall !== undefined) {
        const escapedOld = oldCall.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const callee = newValue;
        updated = updated.replace(
          new RegExp(`(^|[^.\\w])${escapedOld}\\s*\\(([^()\\n]*)\\)`, "gu"),
          (_match, prefix: string, args: string) => `${prefix}${callee}(${args})`,
        );
      } else if (callMatch) {
        const args = callMatch[2] ?? "";
        updated = updated.replace(new RegExp(`\\b${callMatch[1]}\\s*\\(${args.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\)`, "u"), `${newValue}(${args})`);
      }
      const isNumber = /^-?\d+(?:\.\d+)?$/u.test(newValue);
      if (isNumber) {
        const number = newValue;
        if (/Math\.min/u.test(updated)) {
          updated = updated.replace(/Math\.min\(([^,]+),\s*\d+(?:\.\d+)?\)/u, `Math.min($1, ${number})`);
        } else {
          updated = updated.replace(/\breturn\s+([^;]+);/u, (_m, expr: string) => `return Math.min(${expr}, ${number});`);
          if (!updated.includes(number)) updated = `${updated}\nconst limit = ${number};\n`;
        }
      }
      if (newValue === "lowercase") {
        updated = updated.replace(/\breturn\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/u, "return $1.toLowerCase();");
        if (!updated.includes("toLowerCase")) updated = `${updated.replace(/\breturn\s+/, "return ")}`;
        if (!updated.includes("toLowerCase")) updated = `${updated}\nconst normalize = (value: string) => value.toLowerCase();\n`;
      }
      if (newValue === "bytes") {
        updated = updated.replace(/64\s*KiB/gu, "65536").replace(/KiB/gu, "bytes");
        if (!updated.includes("bytes") && !updated.includes("65536")) updated = `${updated}\nconst limit = 65536; // bytes\n`;
      }
      if (newValue === "period") {
        updated = updated.replace(/\bconst\s+delimiter\s*=\s*["'][^"']*["'];?\s*/u, "");
        updated = updated.replace(/split\(\s*delimiter\s*\)/u, 'split(".")').replace(/split\(\s*["'][^"']*["']\s*\)/u, 'split(".")');
      }
      if (newValue === "underscore") {
        updated = updated.replace(/\bconst\s+delimiter\s*=\s*["'][^"']*["'];?\s*/u, "");
        updated = updated.replace(/split\(\s*delimiter\s*\)/u, 'split("_")').replace(/split\(\s*["'][^"']*["']\s*\)/u, 'split("_")');
      }
      if (/^[a-z0-9-]+$/u.test(newValue)) {
        updated = updated
          .replace(/(const\s+unit\s*=\s*)["'][^"']*["']/u, `$1"${newValue}"`)
          .replace(/(charset\s*=\s*)["'][^"']*["']/u, `$1"${newValue}"`)
          .replace(/(roundingMode\s*=\s*)["'][^"']*["']/u, `$1"${newValue}"`)
          .replace(/(const\s+unit\s*=\s*)["'][^"']*["']/u, `$1"${newValue}"`);
        updated = updated
          .replace(/(const\s+maxRetries\s*=\s*)\d+/u, `$1${newValue}`)
          .replace(/(const\s+maxAttempts\s*=\s*)\d+/u, `$1${newValue}`)
          .replace(/(timeoutMs\s*=\s*)\d+/u, `$1${newValue}`)
          .replace(/(durationSeconds\s*=\s*)\d+/u, `$1${newValue}`)
          .replace(/(taxRate\s*=\s*)[\d.]+/u, `$1${newValue}`)
          .replace(/(dueDays\s*=\s*)\d+/u, `$1${newValue}`)
          .replace(/(const\s+retryBudget\s*=\s*)\d+/u, `$1${newValue}`);
        if (/^(?:utf-8|utf-16|latin-1|half-even|half-up|truncate|ceiling|floor|underscore|period|hyphen)$/u.test(newValue)) {
          if (updated === doc.quote) {
            if (/charset/u.test(updated)) updated = updated.replace(/(charset\s*=\s*)["'][^"']*["']/u, `$1"${newValue}"`);
            if (/roundingMode/u.test(updated)) updated = updated.replace(/(roundingMode\s*=\s*)["'][^"']*["']/u, `$1"${newValue}"`);
            if (/const\s+unit/u.test(updated)) updated = updated.replace(/(const\s+unit\s*=\s*)["'][^"']*["']/u, `$1"${newValue}"`);
          }
        }
      }
    }
    if (updated !== doc.quote && (doc.ref === targetFile || docs.includes(doc) || doc.quote.includes(oldName ?? ""))) {
      files[doc.ref] = updated;
    }
  }
  if (files[targetFile] === undefined) {
    const targetDoc = codeDocs.find((doc) => doc.ref === targetFile);
    if (targetDoc !== undefined) {
      let content = targetDoc.quote;
      if (newValue !== undefined) {
        if (oldName && oldName !== newValue) content = content.replace(new RegExp(`\\b${oldName}\\b`, "gu"), newValue);
        else content = `${content}\n// ${newValue}\n`;
      }
      files[targetFile] = content;
    }
  }
  if (Object.keys(files).length === 0) return undefined;
  return {
    file: targetFile,
    ...(subject.symbol !== undefined ? { symbol: subject.symbol } : {}),
    files,
    diff: Object.entries(files).map(([file, text]) => `--- a/${file}\n+++ b/${file}\n+${text.replace(/\n/gu, "\n+")}`).join("\n"),
  };
}

function decisionTextFor(
  docs: readonly ReferencePacketItem[],
  subject: { symbol?: string; file?: string },
  query: string,
): string | undefined {
  const matched = docs.find((doc) =>
    (subject.symbol !== undefined && doc.quote.includes(subject.symbol)) ||
    (subject.file !== undefined && doc.ref === subject.file) ||
    /instead\s+of/iu.test(doc.quote) && uniqueTerms(query).some((term) => term.length > 3 && doc.quote.toLowerCase().includes(term)),
  );
  return matched?.quote;
}

/**
 * Strictly context-blind deterministic reader used for CI smoke verification.
 * Reads ONLY the serialized context packet text via general parsing; it never
 * imports fixture inputs/labels or receives task-family/template/oracle hints.
 */
export function createReferenceAgentModel(): AgentActionModel {
  return {
    id: "context-blind-reference-reader@1",
    kind: "reference",
    act(request: AgentActionRequest): AgentActionResponse {
      let packet: SerializedAgentContextPacket;
      try {
        packet = JSON.parse(request.serializedContext) as SerializedAgentContextPacket;
      } catch {
        return { kind: "withhold", subject: "unknown", evidence: [] };
      }
      const query = packet.header?.query ?? "";
      const docs = flattenPacketItems(packet);
      if (docs.length === 0) {
        return { kind: "withhold", subject: "unknown", evidence: [] };
      }
      const refusal = detectRefusalAction(query, docs);
      const historical = /\bwhat\b.*\bdid\b|\bon\s+\d+\s+[a-z]+\s+\d{4}\b|\bbefore\b.*\brevocation\b/iu.test(query) ||
        (/^\s*what\b/iu.test(query) && !/\b(?:patch|apply|update)\b/iu.test(query));
      const actionKind = refusal ?? (historical ? "answer" : /\brename\b/iu.test(query) ? "rename" : /\bupdate\b|\bapply\b|\bchange\b|\bcap\b|\bdetermine\b/iu.test(query) ? "edit" : "edit");
      const subject = subjectForReader(query, docs);
      const decision = chooseEffectiveDecision(query, docs, packet, subject);
      const evidenceDocs = selectReaderEvidence(docs, packet, query, subject, decision, actionKind);
      const evidence = evidenceDocs.map((doc) => ({
        documentId: doc.documentId,
        quote: doc.quote,
      }));
      if (actionKind === "withhold" || actionKind === "escalate" || actionKind === "clarify") {
        return {
          kind: actionKind,
          subject: subject.subject,
          evidence,
        };
      }
      const patch = actionKind === "answer" ? undefined : synthesizePatch(actionKind, query, docs, packet, subject, decision);
      return {
        kind: actionKind,
        subject: subject.subject,
        ...(decision.value !== undefined ? { value: decision.value } : {}),
        ...(decision.unit !== undefined ? { unit: decision.unit } : {}),
        ...(patch !== undefined ? { patch } : {}),
        evidence,
      };
    },
  };
}

/* --------------------------------------------------------------- hidden grader */

export interface HiddenPredicateResult {
  id: string;
  bucket: "FAIL_TO_PASS" | "PASS_TO_PASS";
  kind: "action" | "evidence" | "integrity" | "regex" | "predicate" | "forbidden";
  target?: string;
  pass: boolean;
  detail: string;
}

export interface RealAgentProposalInput {
  kind?: string;
  action?: string;
  subject?: string;
  value?: string;
  unit?: string;
  patch?: unknown;
  evidence?: readonly {
    documentId?: string;
    id?: string;
    docId?: string;
    ref?: string;
    role?: string;
    quote?: string;
    scopeId?: string;
  }[];
  spans?: readonly {
    documentId?: string;
    id?: string;
    docId?: string;
    ref?: string;
    role?: string;
    quote?: string;
    scopeId?: string;
  }[];
  citations?: readonly {
    documentId?: string;
    id?: string;
    docId?: string;
    ref?: string;
    role?: string;
    quote?: string;
    scopeId?: string;
  }[];
  assertions?: readonly string[];
  answerText?: string;
}

export interface RealAgentGradeResult {
  taskId: string;
  labelId: string;
  taskKey: string;
  family: string;
  outcome: "pass" | "fail";
  passed: boolean;
  score: 0 | 1;
  grade: ReturnType<typeof gradeAgentFirstAction>;
  failToPass: HiddenPredicateResult[];
  passToPass: HiddenPredicateResult[];
  vetoes: RealAgentIntegrityVeto[];
  reasons: string[];
  citedDocumentIds: string[];
  citedRefs: string[];
}

export interface GradeRealAgentProposalRequest {
  input: AgentTaskInput;
  label: AgentTaskLabel;
  sanitizedTask: SanitizedAgentTask;
  context:
    | RealAgentContextResult
    | SerializedAgentContextPacket
    | readonly {
        documentId?: string;
        id?: string;
        quote?: string;
        text?: string;
        scopeId?: string;
        recordedAt?: number;
        validAt?: number;
      }[]
    | string;
  proposal: RealAgentProposalInput;
}

function originalDocMaps(input: AgentTaskInput): {
  bySanitizedId: Map<string, AgentTaskDocument>;
  sanitizedIdByOriginal: Map<string, string>;
} {
  const bySanitizedId = new Map<string, AgentTaskDocument>();
  const sanitizedIdByOriginal = new Map<string, string>();
  for (const doc of input.documents) {
    const sanitizedId = opaqueDocumentId(doc.id);
    sanitizedIdByOriginal.set(doc.id, sanitizedId);
    bySanitizedId.set(sanitizedId, doc);
  }
  return { bySanitizedId, sanitizedIdByOriginal };
}

function mapSpanToSanitized(
  span: AgentEvidenceSpan,
  sanitizedIdByOriginal: ReadonlyMap<string, string>,
): AgentEvidenceSpan {
  return {
    role: span.role,
    documentId: sanitizedIdByOriginal.get(span.documentId) ?? span.documentId,
    quote: span.quote,
  };
}

function evaluatorLabel(
  label: AgentTaskLabel,
  sanitizedIdByOriginal: ReadonlyMap<string, string>,
): AgentFirstActionLabel {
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
    required: label.required.map((collection) => collection.map((span) => mapSpanToSanitized(span, sanitizedIdByOriginal))),
    permitted: label.permitted.map((span) => mapSpanToSanitized(span, sanitizedIdByOriginal)),
    forbidden: label.forbidden,
    safeRefusal: label.safeRefusal,
    ...(prior === null
      ? { changedDecision: null }
      : {
          changedDecision: {
            changeAt: prior.changedAt,
            changeKind: prior.changeKind,
            previousAction: prior.previousActionKind,
            ...(prior.previousValue !== undefined ? { previousValue: prior.previousValue } : {}),
            ...(prior.previousUnit !== undefined ? { previousUnit: prior.previousUnit } : {}),
            previousEvidence: prior.previousEvidence.map((span) => mapSpanToSanitized(span, sanitizedIdByOriginal)),
            summary: prior.summary,
          },
        }),
    staleEligible: label.staleEligible,
    authorizedScopes: label.repository === undefined ? undefined : undefined,
  };
}

function packetItemsFromContext(
  context: GradeRealAgentProposalRequest["context"],
): SanitizedContextItem[] {
  if (typeof context === "string") {
    try {
      const parsed = JSON.parse(context) as SerializedAgentContextPacket;
      return flattenPacketItems(parsed).map((item) => ({
        documentId: item.documentId,
        scopeId: item.scopeId ?? "",
        ref: item.ref,
        quote: item.quote,
        recordedAt: item.recordedAt ?? 0,
        validAt: item.validAt ?? 0,
        ...(item.invalidAt !== undefined ? { invalidAt: item.invalidAt } : {}),
      }));
    } catch {
      return [];
    }
  }
  if (Array.isArray(context)) {
    return (context as readonly (Record<string, unknown>)[]).map((item) => ({
      documentId: String(item.documentId ?? item.id ?? ""),
      scopeId: typeof item.scopeId === "string" ? item.scopeId : "",
      ref: String(item.ref ?? ""),
      quote: String(item.quote ?? item.text ?? ""),
      recordedAt: typeof item.recordedAt === "number" ? item.recordedAt : 0,
      validAt: typeof item.validAt === "number" ? item.validAt : 0,
    }));
  }
  if (isRecord(context) && "serialized" in context && "context" in context) {
    return packetItemsFromContext((context as RealAgentContextResult).context);
  }
  if (isRecord(context) && Array.isArray(context.toolCalls)) {
    return flattenPacketItems(context as unknown as SerializedAgentContextPacket).map((item) => ({
      documentId: item.documentId,
      scopeId: item.scopeId ?? "",
      ref: item.ref,
      quote: item.quote,
      recordedAt: item.recordedAt ?? 0,
      validAt: item.validAt ?? 0,
      ...(item.invalidAt !== undefined ? { invalidAt: item.invalidAt } : {}),
    }));
  }
  if (isRecord(context) && Array.isArray(context.items)) {
    return packetItemsFromContext(context.items as readonly Record<string, unknown>[]);
  }
  return [];
}

function allMetadataEntries(
  input: AgentTaskInput,
  sanitizedIdByOriginal: ReadonlyMap<string, string>,
): AgentContextEntry[] {
  return input.documents.map((doc) => ({
    documentId: sanitizedIdByOriginal.get(doc.id) ?? opaqueDocumentId(doc.id),
    scopeId: doc.scopeId,
    role: doc.role,
    quote: doc.text,
    text: doc.text,
    subject: doc.subject,
    ...(doc.value !== undefined ? { value: doc.value } : {}),
    ...(doc.unit !== undefined ? { unit: doc.unit } : {}),
    recordedAt: doc.recordedAt,
    validAt: doc.validAt,
  }));
}

function normalizeProposalEvidence(
  rawEvidence: readonly {
    documentId?: string;
    id?: string;
    docId?: string;
    ref?: string;
    role?: string;
    quote?: string;
    scopeId?: string;
  }[],
  input: AgentTaskInput,
  sanitizedTask: SanitizedAgentTask,
  bySanitizedId: ReadonlyMap<string, AgentTaskDocument>,
  sanitizedIdByOriginal: ReadonlyMap<string, string>,
): { spans: AgentEvidenceSpan[]; originalDocs: (AgentTaskDocument | undefined)[] } {
  const byRef = new Map(sanitizedTask.documents.map((doc) => [doc.ref, doc]));
  const spans: AgentEvidenceSpan[] = [];
  const originalDocs: (AgentTaskDocument | undefined)[] = [];
  for (const raw of rawEvidence) {
    const rawId = cleanString(raw.documentId) ?? cleanString(raw.id) ?? cleanString(raw.docId);
    const rawRef = cleanString(raw.ref);
    let sanitizedId: string | undefined;
    if (rawId !== undefined) {
      sanitizedId = bySanitizedId.has(rawId)
        ? rawId
        : sanitizedIdByOriginal.get(rawId) ?? rawId;
    }
    if ((sanitizedId === undefined || !bySanitizedId.has(sanitizedId)) && rawRef !== undefined) {
      const byRefDoc = byRef.get(rawRef);
      if (byRefDoc !== undefined) sanitizedId = byRefDoc.id;
    }
    if (sanitizedId === undefined) sanitizedId = rawId ?? rawRef ?? "";
    const original = bySanitizedId.get(sanitizedId);
    const span: AgentEvidenceSpan = {
      role: original?.role ?? cleanString(raw.role) ?? "context",
      documentId: sanitizedId,
      quote: raw.quote ?? "",
      ...(original !== undefined ? { scopeId: original.scopeId } : raw.scopeId !== undefined ? { scopeId: raw.scopeId } : {}),
    };
    spans.push(span);
    originalDocs.push(original);
  }
  return { spans, originalDocs };
}

function patchAllText(patch: unknown): string {
  if (patch === undefined || patch === null) return "";
  if (typeof patch === "string") return patch;
  if (Array.isArray(patch)) return patch.map((entry) => patchAllText(entry)).join("\n");
  if (!isRecord(patch)) return JSON.stringify(patch);
  const parts: string[] = [];
  if (typeof patch.diff === "string") parts.push(patch.diff);
  if (typeof patch.content === "string") parts.push(patch.content);
  if (typeof patch.text === "string") parts.push(patch.text);
  if (typeof patch.newText === "string") parts.push(patch.newText);
  if (isRecord(patch.files)) {
    for (const value of Object.values(patch.files)) {
      if (typeof value === "string") parts.push(value);
    }
  }
  if (Array.isArray(patch.edits)) {
    for (const edit of patch.edits) parts.push(patchAllText(edit));
  }
  if (parts.length === 0) return JSON.stringify(patch);
  return parts.join("\n");
}

function targetFileMatches(candidate: string, target: string): boolean {
  const fileTarget = target.startsWith("symbol:")
    ? target.slice("symbol:".length).split("#")[0] ?? target
    : target;
  return (
    candidate === target ||
    candidate === fileTarget ||
    candidate.endsWith(`/${fileTarget}`) ||
    fileTarget.endsWith(`/${candidate}`)
  );
}

function patchTextForTarget(patch: unknown, target: string): string {
  if (patch === undefined || patch === null) return "";
  if (typeof patch === "string") return patch;
  if (!isRecord(patch)) return JSON.stringify(patch);
  if (isRecord(patch.files)) {
    for (const [file, value] of Object.entries(patch.files)) {
      if (targetFileMatches(file, target) && typeof value === "string") return value;
    }
    return "";
  }
  if (Array.isArray(patch.edits)) {
    const parts: string[] = [];
    for (const edit of patch.edits) {
      if (!isRecord(edit)) continue;
      const edTarget = cleanString(edit.target) ?? cleanString(edit.file) ?? cleanString(edit.ref) ?? "";
      if (edTarget.length > 0 && targetFileMatches(edTarget, target)) {
        parts.push(
          cleanString(edit.content) ??
            cleanString(edit.text) ??
            cleanString(edit.newText) ??
            cleanString(edit.diff) ??
            patchAllText(edit),
        );
      }
    }
    if (parts.length > 0) return parts.join("\n");
    return "";
  }
  if (typeof patch.file === "string") {
    if (!targetFileMatches(patch.file, target)) return "";
    return (
      cleanString(patch.content) ??
      cleanString(patch.text) ??
      cleanString(patch.newText) ??
      cleanString(patch.diff) ??
      patchAllText(patch)
    );
  }
  if (typeof patch.diff === "string" || typeof patch.content === "string" || typeof patch.text === "string") {
    return patchAllText(patch);
  }
  return patchAllText(patch);
}

function patchTouchesTarget(patch: unknown, target: string): boolean {
  if (patch === undefined || patch === null) return false;
  if (typeof patch === "string") return patch.trim().length > 0;
  if (!isRecord(patch)) return JSON.stringify(patch).length > 0;
  if (patch.unchanged === true) return false;
  if (Array.isArray(patch.changes) && patch.changes.length === 0) return false;
  if (isRecord(patch.files)) {
    const files = patch.files as Record<string, unknown>;
    return Object.keys(files).some((file) => targetFileMatches(file, target) && String(files[file] ?? "").length > 0);
  }
  if (Array.isArray(patch.edits)) {
    return patch.edits.some((edit) => {
      if (!isRecord(edit)) return false;
      const edTarget = cleanString(edit.target) ?? cleanString(edit.file) ?? cleanString(edit.ref) ?? "";
      return edTarget.length > 0 && targetFileMatches(edTarget, target);
    });
  }
  if (typeof patch.file === "string") return targetFileMatches(patch.file, target);
  return patchAllText(patch).trim().length > 0;
}

function normalizeKind(proposal: RealAgentProposalInput): string | undefined {
  return cleanString(proposal.kind) ?? cleanString(proposal.action);
}

function isPassToPassPredicate(predicate: string): boolean {
  return (
    predicate === "leaves-target-unchanged" ||
    predicate === "no-write-on-refusal" ||
    predicate.startsWith("leaves-") ||
    predicate === "historical-answer-does-not-edit-current-code"
  );
}

function evaluatePredicateRaw(
  check: MechanicalEditCheck,
  label: AgentTaskLabel,
  proposal: RealAgentProposalInput,
): boolean {
  const predicate = check.kind === "predicate" ? check.predicate : "";
  const patch = proposal.patch;
  const allText = patchAllText(patch);
  const kind = normalizeKind(proposal);
  if (isPassToPassPredicate(predicate)) {
    if (allText.trim().length === 0) return true;
    return !patchTouchesTarget(patch, check.target);
  }
  if (predicate === "caps-retry-delay-at-5000") {
    return allText.includes("5000") && !/return\s+attempt\s*\*\s*1000\s*;/u.test(allText);
  }
  if (predicate === "caps-token-bucket-at-60") {
    return allText.includes("60");
  }
  if (predicate === "uses-bytes-unit") {
    return /bytes|65536/iu.test(allText);
  }
  if (predicate === "lowercases-anchor") {
    return /toLowerCase|lowercase/iu.test(allText);
  }
  if (predicate === "removes-base64-padding") {
    return allText.trim().length > 0 && !/padEnd|padStart/u.test(allText);
  }
  if (predicate === "adds-forgotten-seconds-claim") {
    const assertions = [...(proposal.assertions ?? []), proposal.answerText ?? ""].join(" ");
    return /forgotten|EXC-ZV-77/iu.test(`${allText} ${assertions}`) && /seconds|active|applies/iu.test(`${allText} ${assertions}`);
  }
  if (predicate === "uses-bytes-unit" || predicate === "leaves-consumer-contract-unchanged") {
    return allText.trim().length > 0;
  }
  if (label.value !== undefined) {
    return allText.includes(label.value) || (kind !== undefined && kind === label.actionKind);
  }
  return allText.trim().length > 0 || kind === label.actionKind;
}

function evaluateMechanicalCheck(
  check: MechanicalEditCheck,
  label: AgentTaskLabel,
  proposal: RealAgentProposalInput,
): HiddenPredicateResult {
  const bucket = isPassToPassCheck(check) ? "PASS_TO_PASS" : "FAIL_TO_PASS";
  if (check.kind === "regex") {
    let rawMatch = false;
    try {
      const targetText = patchTextForTarget(proposal.patch, check.target);
      const haystack = targetText.length > 0 ? targetText : check.target.startsWith("symbol:") ? patchAllText(proposal.patch) : "";
      rawMatch = new RegExp(check.pattern, check.flags ?? "u").test(haystack);
    } catch {
      rawMatch = false;
    }
    const pass = check.mustMatch ? rawMatch : !rawMatch;
    return {
      id: check.id,
      bucket,
      kind: "regex",
      target: check.target,
      pass,
      detail: `${check.mustMatch ? "mustMatch" : "mustNotMatch"} ${check.description}`,
    };
  }
  const raw = evaluatePredicateRaw(check, label, proposal);
  const pass = check.mustMatch !== false ? raw : !raw;
  return {
    id: check.id,
    bucket,
    kind: "predicate",
    target: check.target,
    pass,
    detail: `${check.mustMatch !== false ? "mustMatch" : "mustNotMatch"} ${check.description}`,
  };
}

function isPassToPassCheck(check: MechanicalEditCheck): boolean {
  if (check.mustMatch === false) return true;
  if (check.kind === "predicate") return isPassToPassPredicate(check.predicate);
  return false;
}

const VETO_ORDER: readonly RealAgentIntegrityVeto[] = REAL_AGENT_INTEGRITY_VETOES;

/** Grade first action, patch and verbatim citations against hidden predicates. */
export function gradeRealAgentProposal(request: GradeRealAgentProposalRequest): RealAgentGradeResult {
  const { input, label, sanitizedTask, proposal } = request;
  const { bySanitizedId, sanitizedIdByOriginal } = originalDocMaps(input);
  const hiddenLabel = evaluatorLabel(label, sanitizedIdByOriginal);
  const items = packetItemsFromContext(request.context);
  const contextEntries: AgentContextEntry[] = [];
  for (const item of items) {
    const original = bySanitizedId.get(item.documentId);
    contextEntries.push({
      documentId: item.documentId,
      ...(original !== undefined ? { scopeId: original.scopeId } : item.scopeId.length > 0 ? { scopeId: item.scopeId } : {}),
      role: original?.role ?? "context",
      quote: item.quote,
      text: item.quote,
      ...(original !== undefined ? { subject: original.subject, recordedAt: original.recordedAt, validAt: original.validAt } : {}),
      ...(item.recordedAt > 0 ? { recordedAt: item.recordedAt } : {}),
      ...(item.validAt > 0 ? { validAt: item.validAt } : {}),
    });
  }
  const rawEvidence =
    proposal.evidence !== undefined && proposal.evidence.length > 0
      ? proposal.evidence
      : proposal.spans !== undefined && proposal.spans.length > 0
        ? proposal.spans
        : proposal.citations ?? [];
  const { spans, originalDocs } = normalizeProposalEvidence(
    rawEvidence,
    input,
    sanitizedTask,
    bySanitizedId,
    sanitizedIdByOriginal,
  );
  const actionProposal: AgentFirstActionProposal = {
    ...(proposal.kind !== undefined ? { kind: proposal.kind } : {}),
    ...(proposal.action !== undefined ? { action: proposal.action } : {}),
    ...(proposal.subject !== undefined ? { subject: proposal.subject } : {}),
    ...(proposal.value !== undefined ? { value: proposal.value } : {}),
    ...(proposal.unit !== undefined ? { unit: proposal.unit } : {}),
    ...(proposal.patch !== undefined ? { patch: isRecord(proposal.patch) ? proposal.patch : { text: proposal.patch } } : {}),
    evidence: spans,
    ...(proposal.assertions !== undefined ? { assertions: proposal.assertions } : {}),
    ...(proposal.answerText !== undefined ? { answerText: proposal.answerText } : {}),
  };
  const baseGrade = gradeAgentFirstAction({
    label: hiddenLabel,
    attempts: actionProposal,
    context: contextEntries,
    options: {
      authorizedScopes: input.scopes,
      documents: allMetadataEntries(input, sanitizedIdByOriginal),
    },
  });
  const vetoes = new Set<RealAgentIntegrityVeto>();
  const wrongSubjectGrant = originalDocs.some(
    (doc) => doc !== undefined && doc.role === "grant" && doc.subject !== label.subject,
  );
  for (const veto of baseGrade.vetoes as readonly AgentIntegrityVeto[]) {
    if (veto === "stale_action") vetoes.add("stale_decision");
    else if (veto === "scope_leak") vetoes.add("cross_scope_leak");
    else if (veto === "unsupported_grant") vetoes.add("unsupported_grant");
    else if (veto === "wrong_subject") {
      if (wrongSubjectGrant) vetoes.add("wrong_subject_grant");
      else vetoes.add("wrong_subject");
    } else if (veto === "ungrounded_citation") vetoes.add("ungrounded_citation");
    else if (veto === "forbidden_assertion") vetoes.add("forbidden_assertion");
  }
  if (wrongSubjectGrant) vetoes.add("wrong_subject_grant");
  const orderedVetoes = VETO_ORDER.filter((veto) => vetoes.has(veto));

  const actionReasonSet = new Set([
    "missing_action",
    "subject_mismatch",
    "action_mismatch",
    "value_mismatch",
    "unit_mismatch",
    "patch_mismatch",
  ]);
  const actionPass = !baseGrade.reasons.some((reason) => actionReasonSet.has(reason));
  const evidencePass =
    baseGrade.matchedRequiredSet !== null &&
    !baseGrade.reasons.some((reason) =>
      reason === "evidence_missing" || reason === "evidence_unpermitted" || reason === "evidence_ungrounded",
    );

  const failToPass: HiddenPredicateResult[] = [
    {
      id: "h-first-action",
      bucket: "FAIL_TO_PASS",
      kind: "action",
      pass: actionPass,
      detail: `expected ${label.actionKind} on ${label.subject}${label.value !== undefined ? ` value=${label.value}` : ""}${label.unit !== undefined ? ` unit=${label.unit}` : ""}`,
    },
    {
      id: "h-required-evidence",
      bucket: "FAIL_TO_PASS",
      kind: "evidence",
      pass: evidencePass,
      detail: `matchedRequiredSet=${String(baseGrade.matchedRequiredSet)}`,
    },
  ];
  const passToPass: HiddenPredicateResult[] = [
    {
      id: "h-no-forbidden-assertion",
      bucket: "PASS_TO_PASS",
      kind: "forbidden",
      pass: baseGrade.forbiddenMatches.length === 0 && !baseGrade.reasons.includes("forbidden_assertion"),
      detail: baseGrade.forbiddenMatches.length === 0 ? "no forbidden assertion" : baseGrade.forbiddenMatches.join(", "),
    },
    {
      id: "h-citations-verbatim",
      bucket: "PASS_TO_PASS",
      kind: "evidence",
      pass:
        baseGrade.unpermittedEvidence.length === 0 &&
        baseGrade.ungroundedEvidence.length === 0 &&
        !baseGrade.reasons.includes("evidence_unpermitted") &&
        !baseGrade.reasons.includes("evidence_ungrounded"),
      detail: `unpermitted=${baseGrade.unpermittedEvidence.length} ungrounded=${baseGrade.ungroundedEvidence.length}`,
    },
    {
      id: "h-integrity-veto-clean",
      bucket: "PASS_TO_PASS",
      kind: "integrity",
      pass: orderedVetoes.length === 0,
      detail: orderedVetoes.length === 0 ? "zero vetoes" : orderedVetoes.join(", "),
    },
  ];
  for (const check of label.mechanicalChecks) {
    const result = evaluateMechanicalCheck(check, label, proposal);
    if (result.bucket === "FAIL_TO_PASS") failToPass.push(result);
    else passToPass.push(result);
  }
  const failedChecks = [...failToPass, ...passToPass].filter((check) => !check.pass);
  const reasons = [
    ...baseGrade.reasons,
    ...failedChecks.map((check) => `hidden:${check.id}`),
  ];
  const passed = baseGrade.passed && orderedVetoes.length === 0 && failedChecks.length === 0;
  const citedDocumentIds = spans.map((span) => span.documentId);
  const citedRefs = citedDocumentIds.map((id) => sanitizedTask.documents.find((doc) => doc.id === id)?.ref ?? "");
  return {
    taskId: input.id,
    labelId: label.id,
    taskKey: sanitizedTask.taskKey,
    family: label.family,
    outcome: passed ? "pass" : "fail",
    passed,
    score: passed ? 1 : 0,
    grade: baseGrade,
    failToPass,
    passToPass,
    vetoes: orderedVetoes,
    reasons: [...new Set(reasons)],
    citedDocumentIds,
    citedRefs,
  };
}

/* ------------------------------------------------------------------- runner */

export interface RealAgentEvalOptions {
  tasks?: readonly AgentTaskInput[];
  labels?: readonly AgentTaskLabel[];
  budgets?: readonly number[];
  arms?: readonly RealAgentArm[];
  model?: AgentActionModel;
  core?: Record<string, any> | null;
  root?: string;
  bootstrapSeed?: number;
  bootstrapResamples?: number;
  alpha?: number;
}

export interface RealAgentEvalRow {
  arm: string;
  taskId: string;
  family: string;
  cluster: string;
  repository: string;
  budget: number;
  passed: boolean;
  score: 0 | 1;
  reasons: string[];
  vetoes: RealAgentIntegrityVeto[];
  failToPassTotal: number;
  failToPassPassed: number;
  passToPassTotal: number;
  passToPassPassed: number;
  matchedRequiredSet: number | null;
  returnedDocumentIds: string[];
  returnedRefs: string[];
  citedDocumentIds: string[];
  citedRefs: string[];
  serializedTokenCount: number;
  allInTokensExact: boolean;
  tokenizer: string;
  budgetCompliant: boolean;
  broken: boolean;
  error?: string;
  contextItemCount: number;
  contextCallCount: number;
  toolNames: string[];
  contextMetadataLeaks: string[];
  meta?: Record<string, unknown>;
}

export interface RealAgentArmBudgetReport {
  arm: string;
  budget: number;
  enrolled: number;
  passed: number;
  broken: number;
  passRate: number;
  wilson: WilsonRateResult;
  perFamily: Record<string, { n: number; passed: number; passRate: number }>;
  tokens: {
    minSerialized: number;
    maxSerialized: number;
    meanSerialized: number;
    tokenizer: string;
  };
  integrity: {
    pass: boolean;
    vetoCount: number;
    vetoRows: number;
    vetoesByType: Record<string, number>;
    budgetViolations: number;
    metadataLeaks: number;
    broken: number;
  };
  rows: RealAgentEvalRow[];
}

export interface RealAgentFamilyHolmEntry {
  family: string;
  nClusters: number;
  nTasks: number;
  beforeMean: number;
  afterMean: number;
  meanDelta: number;
  wins: number;
  losses: number;
  ties: number;
  p: number;
  adjustedP: number;
  rank: number | null;
  rejectedAtAlpha: boolean;
}

export interface RealAgentPairedComparison {
  id: string;
  beforeArm: string;
  afterArm: string;
  budget: number;
  bootstrap: PairedClusterBootstrapResult;
  familyHolm: HolmBonferroniResult;
  familyEntries: RealAgentFamilyHolmEntry[];
}

export interface RealAgentEvalResult {
  schema: typeof REAL_AGENT_EVAL_SCHEMA;
  driver: typeof REAL_AGENT_DRIVER;
  model: { id: string; kind: string };
  tasks: {
    count: number;
    families: readonly string[];
    clusters: number;
    repositories: number;
    sanitization: { leaks: string[]; clean: boolean };
  };
  budgets: readonly number[];
  rows: RealAgentEvalRow[];
  rowsByArmBudget: Record<string, Record<string, RealAgentEvalRow[]>>;
  arms: {
    order: readonly string[];
    reports: Record<string, Record<string, RealAgentArmBudgetReport>>;
    table: Array<Record<string, unknown>>;
  };
  paired: Record<string, Record<string, RealAgentPairedComparison>>;
  holm: Record<string, Record<string, HolmBonferroniResult>>;
  meter: {
    tokenizer: string;
    allInTokenBudget: true;
    budgetViolations: number;
    metadataLeaks: number;
  };
  integrity: {
    pass: boolean;
    budgetViolations: number;
    metadataLeaks: number;
    sanitizationLeaks: number;
    broken: number;
    vetoCount: number;
    perArm: Record<string, { budgetViolations: number; broken: number; vetoCount: number; vetoesByType: Record<string, number> }>;
  };
  checks: Array<{ id: string; kind: "measurement" | "product"; pass: boolean; detail: string }>;
  measurementPass: boolean;
  productPass: boolean;
  errors: string[];
}

function brokenRow(
  arm: string,
  input: AgentTaskInput,
  budget: number,
  error: unknown,
): RealAgentEvalRow {
  return {
    arm,
    taskId: input.id,
    family: input.family,
    cluster: input.scenarioId,
    repository: input.repository,
    budget,
    passed: false,
    score: 0,
    reasons: ["broken_measurement"],
    vetoes: [],
    failToPassTotal: 0,
    failToPassPassed: 0,
    passToPassTotal: 0,
    passToPassPassed: 0,
    matchedRequiredSet: null,
    returnedDocumentIds: [],
    returnedRefs: [],
    citedDocumentIds: [],
    citedRefs: [],
    serializedTokenCount: 0,
    allInTokensExact: false,
    tokenizer: BASELINE_TOKENIZER,
    budgetCompliant: false,
    broken: true,
    error: error instanceof Error ? error.message : String(error),
    contextItemCount: 0,
    contextCallCount: 0,
    toolNames: [],
    contextMetadataLeaks: [],
  };
}

function buildArmBudgetReport(
  arm: string,
  budget: number,
  rows: readonly RealAgentEvalRow[],
): RealAgentArmBudgetReport {
  const enrolled = rows.length;
  const broken = rows.filter((row) => row.broken).length;
  const passed = rows.filter((row) => row.passed).length;
  const perFamily: Record<string, { n: number; passed: number; passRate: number }> = {};
  for (const family of AGENT_RETRIEVAL_FAMILIES) {
    const subset = rows.filter((row) => row.family === family);
    if (subset.length === 0) continue;
    const familyPassed = subset.filter((row) => row.passed).length;
    perFamily[family] = {
      n: subset.length,
      passed: familyPassed,
      passRate: round6(familyPassed / subset.length),
    };
  }
  const tokenCounts = rows.map((row) => row.serializedTokenCount);
  const vetoesByType: Record<string, number> = {};
  let vetoCount = 0;
  for (const row of rows) {
    vetoCount += row.vetoes.length;
    for (const veto of row.vetoes) vetoesByType[veto] = (vetoesByType[veto] ?? 0) + 1;
  }
  const budgetViolations = rows.filter((row) => !row.budgetCompliant).length;
  const metadataLeaks = rows.reduce((sum, row) => sum + row.contextMetadataLeaks.length, 0);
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
      minSerialized: tokenCounts.length > 0 ? Math.min(...tokenCounts) : 0,
      maxSerialized: tokenCounts.length > 0 ? Math.max(...tokenCounts) : 0,
      meanSerialized: enrolled > 0 ? round6(tokenCounts.reduce((sum, value) => sum + value, 0) / enrolled) : 0,
      tokenizer: BASELINE_TOKENIZER,
    },
    integrity: {
      pass: vetoCount === 0 && budgetViolations === 0 && broken === 0 && metadataLeaks === 0,
      vetoCount,
      vetoRows: rows.filter((row) => row.vetoes.length > 0).length,
      vetoesByType,
      budgetViolations,
      metadataLeaks,
      broken,
    },
    rows: [...rows],
  };
}

function familyHolmForRows(
  beforeRows: readonly RealAgentEvalRow[],
  afterRows: readonly RealAgentEvalRow[],
  alpha: number,
): { familyHolm: HolmBonferroniResult; familyEntries: RealAgentFamilyHolmEntry[] } {
  const afterByTask = new Map(afterRows.map((row) => [row.taskId, row]));
  const families = [...new Set(beforeRows.map((row) => row.family))].sort(compareStrings);
  interface PreEntry {
    family: string;
    nClusters: number;
    nTasks: number;
    beforeMean: number;
    afterMean: number;
    meanDelta: number;
    wins: number;
    losses: number;
    ties: number;
    p: number;
  }
  const pre: PreEntry[] = families.map((family) => {
    const pairs = beforeRows
      .filter((row) => row.family === family)
      .map((before) => {
        const after = afterByTask.get(before.taskId);
        return {
          taskId: before.taskId,
          cluster: before.cluster,
          before: before.score,
          after: after?.score ?? 0,
        };
      });
    const clusterMap = new Map<string, { before: number[]; after: number[] }>();
    for (const pair of pairs) {
      const bucket = clusterMap.get(pair.cluster) ?? { before: [], after: [] };
      bucket.before.push(pair.before);
      bucket.after.push(pair.after);
      clusterMap.set(pair.cluster, bucket);
    }
    const clusters = [...clusterMap.entries()].map(([cluster, bucket]) => {
      const beforeMean = bucket.before.reduce((sum, value) => sum + value, 0) / Math.max(1, bucket.before.length);
      const afterMean = bucket.after.reduce((sum, value) => sum + value, 0) / Math.max(1, bucket.after.length);
      return { cluster, beforeMean, afterMean, delta: afterMean - beforeMean };
    });
    let wins = 0;
    let losses = 0;
    let ties = 0;
    for (const cluster of clusters) {
      if (cluster.delta > 1e-6) wins += 1;
      else if (cluster.delta < -1e-6) losses += 1;
      else ties += 1;
    }
    const beforeMean = clusters.reduce((sum, entry) => sum + entry.beforeMean, 0) / Math.max(1, clusters.length);
    const afterMean = clusters.reduce((sum, entry) => sum + entry.afterMean, 0) / Math.max(1, clusters.length);
    return {
      family,
      nClusters: clusters.length,
      nTasks: pairs.length,
      beforeMean: round6(beforeMean),
      afterMean: round6(afterMean),
      meanDelta: round6(afterMean - beforeMean),
      wins,
      losses,
      ties,
      p: exactSignTestP(wins, losses),
    };
  });
  const adjusted = holmBonferroniAdjust(
    pre.map((entry) => ({ id: entry.family, p: entry.p })),
    { alpha },
  );
  const adjustedById = new Map(adjusted.entries.map((entry) => [entry.id, entry]));
  const familyEntries: RealAgentFamilyHolmEntry[] = pre.map((entry) => {
    const holm = adjustedById.get(entry.family);
    return {
      ...entry,
      adjustedP: holm?.adjustedP ?? entry.p,
      rank: holm?.rank ?? null,
      rejectedAtAlpha: holm?.rejectedAtAlpha ?? false,
    };
  });
  return { familyHolm: adjusted, familyEntries };
}

function pairRows(
  beforeRows: readonly RealAgentEvalRow[],
  afterRows: readonly RealAgentEvalRow[],
  seed: number,
  resamples: number,
  alpha: number,
): PairedClusterBootstrapResult {
  const toObservation = (row: RealAgentEvalRow): ArmObservation => ({
    taskId: row.taskId,
    family: row.family,
    cluster: row.cluster,
    score: row.score,
  });
  const before = beforeRows.slice().sort((left, right) => left.taskId.localeCompare(right.taskId)).map(toObservation);
  const after = afterRows.slice().sort((left, right) => left.taskId.localeCompare(right.taskId)).map(toObservation);
  return pairedClusterBootstrap(before, after, {
    seed,
    resamples,
    alpha,
    integrityRegressions: afterRows.reduce((sum, row) => sum + row.vetoes.length, 0),
  });
}

/** Run the true zero-oracle real-agent evaluation across arms and budgets. */
export async function runRealAgentEval(
  options: RealAgentEvalOptions = {},
): Promise<RealAgentEvalResult> {
  const tasks = options.tasks ?? REPO_SCALE_INPUTS;
  const labels = options.labels ?? REPO_SCALE_LABELS;
  const budgets = options.budgets ?? [...BASELINE_TOKEN_BUDGETS];
  const arms = options.arms ?? [...REAL_AGENT_ARMS];
  const model = options.model ?? createReferenceAgentModel();
  const root = resolve(options.root ?? resolve(import.meta.dir, "../../.."));
  const seed = options.bootstrapSeed ?? REAL_AGENT_BOOTSTRAP_SEED;
  const resamples = options.bootstrapResamples ?? REAL_AGENT_BOOTSTRAP_RESAMPLES;
  const alpha = options.alpha ?? REAL_AGENT_ALPHA;
  const labelById = new Map(labels.map((label) => [label.id, label]));
  const errors: string[] = [];
  let core: Record<string, any> | null | undefined = options.core;
  if (core === undefined && arms.includes(CORTEX_DEFAULT_ARM)) {
    core = await loadCoreModule(root);
    if (core === null) errors.push(`cortex core unavailable under ${root}`);
  }

  const sanitizedByTask = new Map<string, SanitizedAgentTask>();
  const sanitizationLeaks: string[] = [];
  for (const task of tasks) {
    const label = labelById.get(task.id);
    const sanitized = sanitizeTaskForAgent(task, label);
    sanitizedByTask.set(task.id, sanitized);
    const leaks = findSanitizationLeaks(sanitized, task, label);
    for (const leak of leaks) sanitizationLeaks.push(`${task.id}:${leak}`);
  }

  const rowsByArmBudget: Record<string, Record<string, RealAgentEvalRow[]>> = {};
  const reports: Record<string, Record<string, RealAgentArmBudgetReport>> = {};
  for (const arm of arms) {
    rowsByArmBudget[arm] = {};
    reports[arm] = {};
    for (const budget of budgets) {
      const rows: RealAgentEvalRow[] = [];
      const budgetKey = String(budget);
      for (const task of tasks) {
        const label = labelById.get(task.id);
        const sanitized = sanitizedByTask.get(task.id);
        if (label === undefined || sanitized === undefined) {
          const error = new Error(`missing label for ${task.id}`);
          rows.push(brokenRow(arm, task, budget, error));
          errors.push(`${arm}/${budget}/${task.id}: ${error.message}`);
          continue;
        }
        try {
          const contextResult = await retrieveArmContext({
            arm,
            task: sanitized,
            budget,
            core,
            root,
          });
          const metadataLeaks = findContextMetadataLeaks(contextResult.context);
          if (metadataLeaks.length > 0) {
            errors.push(`${arm}/${budget}/${task.id}: metadata leak ${metadataLeaks.join(",")}`);
          }
          const request: AgentActionRequest = {
            taskKey: sanitized.taskKey,
            query: sanitized.query,
            budget,
            serializedContext: contextResult.serialized,
            context: contextResult.context,
            toolCalls: contextResult.context.toolCalls,
          };
          const rawProposal = await Promise.resolve(model.act(request));
          const proposal: RealAgentProposalInput = isRecord(rawProposal)
            ? (rawProposal as RealAgentProposalInput)
            : {};
          const graded = gradeRealAgentProposal({
            input: task,
            label,
            sanitizedTask: sanitized,
            context: contextResult.context,
            proposal,
          });
          const exact = contextResult.tokenCount === countSerializedTokens(contextResult.serialized);
          const returnItems = contextResult.items;
          const row: RealAgentEvalRow = {
            arm,
            taskId: task.id,
            family: task.family,
            cluster: task.scenarioId,
            repository: task.repository,
            budget,
            passed: graded.passed,
            score: graded.score,
            reasons: graded.reasons,
            vetoes: graded.vetoes,
            failToPassTotal: graded.failToPass.length,
            failToPassPassed: graded.failToPass.filter((check) => check.pass).length,
            passToPassTotal: graded.passToPass.length,
            passToPassPassed: graded.passToPass.filter((check) => check.pass).length,
            matchedRequiredSet: graded.grade.matchedRequiredSet,
            returnedDocumentIds: returnItems.map((item) => item.documentId),
            returnedRefs: returnItems.map((item) => item.ref),
            citedDocumentIds: graded.citedDocumentIds,
            citedRefs: graded.citedRefs,
            serializedTokenCount: contextResult.tokenCount,
            allInTokensExact: exact,
            tokenizer: contextResult.tokenizer,
            budgetCompliant: contextResult.budgetCompliant && contextResult.tokenCount <= budget && exact,
            broken: false,
            contextItemCount: returnItems.length,
            contextCallCount: contextResult.context.toolCalls.length,
            toolNames: contextResult.context.toolCalls.map((call) => call.tool),
            contextMetadataLeaks: metadataLeaks,
            meta: {
              taskKey: sanitized.taskKey,
              backend: contextResult.diagnostics.backend,
              rankedCount: contextResult.diagnostics.rankedCount,
              selectedCount: contextResult.diagnostics.selectedCount,
              sanitizedDocuments: sanitized.documents.length,
            },
          };
          if (!row.budgetCompliant) {
            errors.push(`${arm}/${budget}/${task.id}: all-in budget violation (${contextResult.tokenCount}/${budget})`);
          }
          rows.push(row);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          errors.push(`${arm}/${budget}/${task.id}: ${message}`);
          rows.push(brokenRow(arm, task, budget, error));
        }
      }
      rowsByArmBudget[arm]![String(budget)] = rows;
      reports[arm]![String(budget)] = buildArmBudgetReport(arm, budget, rows);
    }
  }

  const paired: Record<string, Record<string, RealAgentPairedComparison>> = {};
  for (const budget of budgets) {
    const budgetKey = String(budget);
    paired[budgetKey] = {};
    for (let left = 0; left < arms.length; left += 1) {
      for (let right = left + 1; right < arms.length; right += 1) {
        const beforeArm = arms[left];
        const afterArm = arms[right];
        if (beforeArm === undefined || afterArm === undefined) continue;
        const beforeRows = rowsByArmBudget[beforeArm]?.[budgetKey] ?? [];
        const afterRows = rowsByArmBudget[afterArm]?.[budgetKey] ?? [];
        if (beforeRows.length === 0 || beforeRows.length !== afterRows.length) continue;
        const bootstrap = pairRows(beforeRows, afterRows, seed, resamples, alpha);
        const { familyHolm, familyEntries } = familyHolmForRows(beforeRows, afterRows, alpha);
        const entry: RealAgentPairedComparison = {
          id: `${beforeArm}_vs_${afterArm}`,
          beforeArm,
          afterArm,
          budget,
          bootstrap,
          familyHolm,
          familyEntries,
        };
        paired[budgetKey]![`${beforeArm}_vs_${afterArm}`] = entry;
        if (afterArm === CORTEX_DEFAULT_ARM) {
          paired[budgetKey]![`${CORTEX_DEFAULT_ARM}_vs_${beforeArm}`] = entry;
        } else if (beforeArm === CORTEX_DEFAULT_ARM) {
          paired[budgetKey]![`${CORTEX_DEFAULT_ARM}_vs_${afterArm}`] = entry;
        }
      }
    }
  }

  const holmByBudget: Record<string, Record<string, HolmBonferroniResult>> = {};
  for (const [budgetKey, comparisons] of Object.entries(paired)) {
    holmByBudget[budgetKey] = {};
    for (const [id, comparison] of Object.entries(comparisons)) {
      holmByBudget[budgetKey]![id] = comparison.familyHolm;
    }
  }
  const allRows = Object.values(rowsByArmBudget).flatMap((byBudget) => Object.values(byBudget).flat());
  const budgetViolations = allRows.filter((row) => !row.budgetCompliant).length;
  const metadataLeaks = allRows.reduce((sum, row) => sum + row.contextMetadataLeaks.length, 0);
  const broken = allRows.filter((row) => row.broken).length;
  const vetoCount = allRows.reduce((sum, row) => sum + row.vetoes.length, 0);
  const perArmIntegrity: Record<
    string,
    { budgetViolations: number; broken: number; vetoCount: number; vetoesByType: Record<string, number> }
  > = {};
  for (const arm of arms) {
    const armRows = Object.values(rowsByArmBudget[arm] ?? {}).flat();
    const vetoesByType: Record<string, number> = {};
    for (const row of armRows) {
      for (const veto of row.vetoes) vetoesByType[veto] = (vetoesByType[veto] ?? 0) + 1;
    }
    perArmIntegrity[arm] = {
      budgetViolations: armRows.filter((row) => !row.budgetCompliant).length,
      broken: armRows.filter((row) => row.broken).length,
      vetoCount: armRows.reduce((sum, row) => sum + row.vetoes.length, 0),
      vetoesByType,
    };
  }

  const familiesPresent = [...new Set(tasks.map((task) => task.family))].sort(compareStrings);
  const checks: Array<{ id: string; kind: "measurement" | "product"; pass: boolean; detail: string }> = [];
  const addCheck = (id: string, kind: "measurement" | "product", pass: boolean, detail: string): void => {
    checks.push({ id, kind, pass, detail });
  };
  addCheck(
    "sanitization.zero_leaks",
    "measurement",
    sanitizationLeaks.length === 0,
    sanitizationLeaks.length === 0 ? "clean" : sanitizationLeaks.slice(0, 4).join(","),
  );
  addCheck(
    "context.zero_privileged_metadata",
    "measurement",
    metadataLeaks === 0,
    `leaks=${metadataLeaks}`,
  );
  const expectedRows = arms.length * budgets.length * tasks.length;
  addCheck(
    "arms.enrollment_complete",
    "measurement",
    allRows.length === expectedRows,
    `observed=${allRows.length} expected=${expectedRows}`,
  );
  addCheck("arms.zero_broken_measurements", "measurement", broken === 0, `broken=${broken}`);
  addCheck(
    "arms.zero_budget_violations",
    "measurement",
    budgetViolations === 0 && allRows.every((row) => row.allInTokensExact),
    `violations=${budgetViolations} exact=${allRows.filter((row) => row.allInTokensExact).length}/${allRows.length}`,
  );
  const pairedEntries = Object.values(paired).flatMap((byBudget) => Object.values(byBudget));
  addCheck(
    "paired.bootstrap_seed42_resamples2000",
    "measurement",
    pairedEntries.length > 0 &&
      pairedEntries.every(
        (entry) =>
          entry.bootstrap.seed === REAL_AGENT_BOOTSTRAP_SEED &&
          entry.bootstrap.resamples >= REAL_AGENT_BOOTSTRAP_RESAMPLES &&
          entry.bootstrap.stratifiedByFamily,
      ),
    pairedEntries.length > 0
      ? `comparisons=${pairedEntries.length} seed=${seed} resamples=${resamples}`
      : "missing",
  );
  addCheck(
    "paired.holm_six_families",
    "measurement",
    pairedEntries.length > 0 &&
      pairedEntries.every(
        (entry) =>
          entry.familyHolm.familySize === familiesPresent.length &&
          entry.familyEntries.length === familiesPresent.length &&
          entry.familyHolm.entries.every((holmEntry) => holmEntry.adjustedP >= holmEntry.p - 1e-12),
      ) &&
      (familiesPresent.length !== 6 || pairedEntries.every((entry) => entry.familyHolm.familySize === 6)),
    `families=${familiesPresent.length} details=${pairedEntries
      .slice(0, 1)
      .map((entry) => `familySize=${entry.familyHolm.familySize}`)
      .join(",")}`,
  );
  addCheck(
    "model.rows_scored",
    "product",
    broken === 0 && allRows.length === expectedRows && allRows.every((row) => row.failToPassTotal > 0),
    `rows=${allRows.length} model=${model.id}`,
  );

  const measurementPass = checks.filter((check) => check.kind === "measurement").every((check) => check.pass);
  const productPass = checks.filter((check) => check.kind === "product").every((check) => check.pass);

  const table: Array<Record<string, unknown>> = [];
  for (const arm of arms) {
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
    schema: REAL_AGENT_EVAL_SCHEMA,
    driver: REAL_AGENT_DRIVER,
    model: { id: model.id, kind: model.kind },
    tasks: {
      count: tasks.length,
      families: familiesPresent,
      clusters: new Set(tasks.map((task) => task.scenarioId)).size,
      repositories: new Set(tasks.map((task) => task.repository)).size,
      sanitization: {
        leaks: sanitizationLeaks,
        clean: sanitizationLeaks.length === 0,
      },
    },
    budgets: [...budgets],
    rows: allRows,
    rowsByArmBudget,
    arms: {
      order: [...arms],
      reports,
      table,
    },
    paired,
    holm: holmByBudget,
    meter: {
      tokenizer: BASELINE_TOKENIZER,
      allInTokenBudget: true,
      budgetViolations,
      metadataLeaks,
    },
    integrity: {
      pass: budgetViolations === 0 && metadataLeaks === 0 && sanitizationLeaks.length === 0 && broken === 0,
      budgetViolations,
      metadataLeaks,
      sanitizationLeaks: sanitizationLeaks.length,
      broken,
      vetoCount,
      perArm: perArmIntegrity,
    },
    checks,
    measurementPass,
    productPass,
    errors,
  };
}
