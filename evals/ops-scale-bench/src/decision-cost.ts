#!/usr/bin/env bun
/**
 * Wave 55 §7 — bounded single-lever retrieval ablations, frozen decision
 * workload, paired q55 scheduling and honest resource accounting
 * (`cortex/decision-cost-report@1`).
 *
 * Command:
 *   bun --no-env-file run evals/ops-scale-bench/src/decision-cost.ts --local
 *
 * The default local matrix runs offline on the W50 ordinary-recall engine over
 * the frozen development inputs (80 routine pair members + 40 hard edge
 * questions). Labels and evaluator IDs are loaded only on the scoring side and
 * never passed to retrieval. Every ablation keeps the same output budget
 * (k=5, maxTokens=4096, readerLimit=4096); a deeper budget is reported
 * separately when `--deeper-budget <n>` is requested.
 *
 * The `resolution` arm is wired to the real Wave 54 W52 resolution product
 * (`CortexEngine.recall({ resolution })` via `createCortexResolutionBackend`
 * and `adaptResolutionResponse`). Dense/deep provider routes remain explicitly
 * `unavailable` offline; no price assumptions are made without explicit rates.
 */

import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  adaptResolutionResponse,
  buildOrdinaryRecallRequest,
  canonicalJson,
  createCortexResolutionBackend,
  loadDefaultFixtureCorpus,
  ordinaryRecallResponseToCandidate,
  sha256Hex,
  type DecisionCandidate,
  type DecisionInput,
  type DecisionLabel,
  type LoadedFixtureCorpus,
  type OrdinaryRecallItemLike,
  type OrdinaryRecallResponseLike,
  type ResolutionResponseLike,
} from "../../decision-support/src/index.ts";
import {
  aggregateDecisionReport,
  scoreCase,
  type DecisionCaseScore,
  type DecisionSupportReport,
} from "../../decision-support/src/scorer.ts";
import {
  MIN_PAIRED_WARM_QUERIES_PER_ARM,
  Q55_ORDER_SCHEMA,
  buildPairedQuerySchedule,
  runPairedQuerySchedule,
  validatePairedQuerySchedule,
  type PairedQuerySchedule,
  type ScheduleQuery,
  type ScheduledQueryRun,
} from "./q55-order.ts";
import {
  summarizeResourceAccounting,
  type LatencyStats,
  type MeterRates,
  type PhaseMeasurement,
  type ResourceAccountingReport,
  type ResourcePhase,
  type ResourceSnapshot,
  type TaskAttempt,
  type TaskMode,
  type TaskOutcome,
} from "./p55-meter.ts";
import {
  computeDecisionCostUsd,
  splitDecisionCostLatency,
  summarizePerArmRss,
  tariffCardFromMeterRates,
  triageDecisionCostRuns,
  type DecisionCostLatencySplit,
  type DecisionCostRunObservation,
  type DecisionCostRunsTriage,
  type DecisionCostUsdResult,
  type PerArmRssReport,
} from "./p63-integrity-triage.ts";

export * from "./p63-integrity-triage.ts";

export const DECISION_COST_SCHEMA = "cortex/decision-cost-report@1" as const;
export const TOKENIZER_ID = "cortex/utf16-quarter@1" as const;

export const ARM_IDS = [
  "merged5",
  "fixed_allocation",
  "top20_repacked5",
  "exact_followup",
  "focused_search",
  "resolution",
] as const;
export type ArmId = (typeof ARM_IDS)[number];

export const ROUTES = ["cpu", "dense", "deep"] as const;
export type RouteId = (typeof ROUTES)[number];

export const FROZEN_WORKLOAD55 = {
  schema: "cortex/decision-workload@1",
  scope: "Cortex-authored development; no sealed, paid, live model, or participant arms",
  registry: "fixture-manifest.json",
  inputsDigest: "f142a0333249cc5edaffe3a10974712de8990bfd09637cf300d67d844f209c22",
  labelsDigest: "1ea2e5db5eba36b0b8885ffd5f0b03b4495f535e8388cdb0e96e9f84dc38f8a3",
  routine: { members: 80, warmReplicates: 3, coldReplicates: 1 },
  hard: { members: 40, warmReplicates: 5, coldReplicates: 1 },
  timing: {
    warmupsPerArm: 5,
    minimumMeasuredWarmPerArm: 200,
    seed: 42,
    schedule: "q55-order",
    separateColdWarm: true,
    cacheIsolation: "per-arm; cold resets on each replicate",
    timeoutDenominator: "all attempts, include errors",
  },
  evaluation: {
    k: 5,
    maxTokens: 4096,
    readerLimit: 4096,
    deeperBudget: "separate",
    arms: ARM_IDS,
    pairedCluster: "family",
    bootstrapSeed: 42,
    resamples: 2000,
    repetitionUnit: "latency only; never inflate quality n",
  },
  cost: {
    amortization: "one complete workload ingest per 1000 attempted reads",
    horizon: 1000,
    currency: "USD",
    priceSource: null,
    priceDisposition:
      "Host compute and storage tariffs unavailable; track quantities separately, cost per correct undefined absent complete observations and rates. No fabricated inference cost or savings claim.",
  },
} as const;

export const HORIZON_TASKS = FROZEN_WORKLOAD55.cost.horizon;
export const DEFAULT_QUICK_ROUTINE_PAIRS = 2;
export const DEFAULT_QUICK_HARD_QUESTIONS = 2;
export const DEFAULT_DEEPER_BUDGET = 8192;
export const DEFAULT_TIMEOUT_MS = 10_000;

/** Frozen synthetic tariff rates used only by the arithmetic positive control. */
export const SYNTHETIC_TARIFF_RATES: MeterRates = {
  currency: "USD",
  inputPerMillionTokens: 3,
  outputPerMillionTokens: 12,
  computePerSecond: 0.01,
};

/** Frozen deterministic token measure for packed reader context. */
export function measureTokens(text: string): number {
  if (typeof text !== "string" || text.length === 0) return 0;
  return Math.ceil(text.length / 4);
}

export interface RecallRequestLike {
  scopeId?: string;
  scopeIds?: readonly string[];
  query: string;
  k: number;
  maxTokens: number;
  asOfValid: number;
  asOfRecorded: number;
  [key: string]: unknown;
}

export interface RecallItemLike {
  id: string;
  type?: string;
  scopeId?: string;
  content?: string;
  score?: number;
  sourceUri?: string;
  citations?: unknown;
  derivedFrom?: readonly string[];
  [key: string]: unknown;
}

export interface RecallResponseLike {
  status: "ok" | "nothing_known" | string;
  items: RecallItemLike[];
  candidateIds?: string[];
  instruction?: false;
  [key: string]: unknown;
}

export interface BackendBuildTiming {
  initialLoadMs: number;
  indexingMs: number;
  enrichmentMs: number;
  initialLoadCalls: number;
  indexingCalls: number;
  docTokens: number;
  docCount: number;
}

export interface BuiltRecallBackend {
  recall: (request: RecallRequestLike) => Promise<RecallResponseLike>;
  build: BackendBuildTiming;
}

export type RecallBackendFactory = (
  input: DecisionInput,
) => BuiltRecallBackend | Promise<BuiltRecallBackend>;

/** Build the same zero-key CortexEngine ordinary-recall backend as W50. */
export async function createCortexRecallBackend(
  input: DecisionInput,
): Promise<BuiltRecallBackend> {
  const t0 = performance.now();
  const core = (await import("@mocaos/cortex-core")) as unknown as {
    CortexEngine: new (options: { now: () => number }) => {
      registerPrincipal: (principal: unknown) => void;
      createScope: (scope: unknown, principal: unknown) => void;
      recordEvidence: (record: unknown, principal: unknown) => Promise<unknown>;
      recall: (request: unknown) => Promise<unknown>;
    };
    generateKeypair: (id: string, kind: string) => unknown;
  };
  const engine = new core.CortexEngine({ now: () => input.asOfRecorded });
  const human = core.generateKeypair("human:decision-support-evaluator", "human");
  engine.registerPrincipal(human);
  const scopeIds = new Set<string>([
    ...input.scopes,
    ...input.documents.map((doc) => doc.scopeId),
  ]);
  for (const scopeId of scopeIds) {
    engine.createScope({ id: scopeId, name: scopeId, kind: "team" }, human);
  }
  const initialLoadMs = Math.max(0, performance.now() - t0);
  let indexingMs = 0;
  let docTokens = 0;
  let docCount = 0;
  for (const doc of input.documents) {
    if (!doc.id || !doc.scopeId || !doc.text) {
      throw new Error("decision-support ordinary recall requires id, scopeId and text");
    }
    const d0 = performance.now();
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
          decisionSupport: true,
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
        },
      },
      human,
    );
    indexingMs += Math.max(0, performance.now() - d0);
    docTokens += measureTokens(doc.text);
    docCount += 1;
  }
  return {
    build: {
      initialLoadMs,
      indexingMs,
      enrichmentMs: 0,
      initialLoadCalls: 1,
      indexingCalls: docCount,
      docTokens,
      docCount,
    },
    recall: async (request) =>
      (await engine.recall({ ...request })) as unknown as RecallResponseLike,
  };
}

// ---------------------------------------------------------------------------
// Reader packing
// ---------------------------------------------------------------------------

export interface PackedItem {
  id: string;
  scopeId?: string;
  content: string;
  tokens: number;
  sourceUri?: string;
  role?: string;
  truncated?: boolean;
  originalTokens?: number;
}

export interface PackResult {
  packedItems: PackedItem[];
  queryTokens: number;
  contentTokens: number;
  measuredInputTokens: number;
  truncated: boolean;
  contentTruncated: boolean;
  droppedForBudget: number;
  droppedByK: number;
  remainingTokens: number;
}

export interface PackOptions {
  k: number;
  maxInputTokens: number;
  queryTokens: number;
}

/** Greedily pack ranked passages under k and the reader token limit. */
export function packItems(
  candidates: readonly RecallItemLike[],
  options: PackOptions,
): PackResult {
  const k = Math.max(0, Math.trunc(options.k));
  const limit = Math.max(0, Math.trunc(options.maxInputTokens));
  const queryTokens = Math.max(0, Math.trunc(options.queryTokens));
  let remaining = Math.max(0, limit - queryTokens);
  const packedItems: PackedItem[] = [];
  const seen = new Set<string>();
  let contentTruncated = false;
  let droppedForBudget = 0;
  let droppedByK = 0;
  for (const candidate of candidates) {
    if (!candidate || typeof candidate.id !== "string" || candidate.id.length === 0) {
      continue;
    }
    const scopeId = typeof candidate.scopeId === "string" ? candidate.scopeId : undefined;
    const dedupeKey = `${scopeId ?? ""}\u0000${candidate.id}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    if (packedItems.length >= k) {
      droppedByK += 1;
      continue;
    }
    const content = typeof candidate.content === "string" ? candidate.content : "";
    const tokens = measureTokens(content);
    if (tokens <= remaining) {
      packedItems.push({
        id: candidate.id,
        ...(scopeId !== undefined ? { scopeId } : {}),
        content,
        tokens,
        ...(typeof candidate.sourceUri === "string" ? { sourceUri: candidate.sourceUri } : {}),
      });
      remaining -= tokens;
      continue;
    }
    if (remaining > 0 && content.length > 0) {
      const cut = content.slice(0, remaining * 4);
      const cutTokens = measureTokens(cut);
      if (cut.length > 0 && cutTokens <= remaining) {
        packedItems.push({
          id: candidate.id,
          ...(scopeId !== undefined ? { scopeId } : {}),
          content: cut,
          tokens: cutTokens,
          ...(typeof candidate.sourceUri === "string" ? { sourceUri: candidate.sourceUri } : {}),
          truncated: true,
          originalTokens: tokens,
        });
        remaining -= cutTokens;
        contentTruncated = true;
        continue;
      }
    }
    droppedForBudget += 1;
  }
  const contentTokens = packedItems.reduce((total, item) => total + item.tokens, 0);
  const measuredInputTokens = queryTokens + contentTokens;
  return {
    packedItems,
    queryTokens,
    contentTokens,
    measuredInputTokens,
    truncated: contentTruncated || droppedForBudget > 0,
    contentTruncated,
    droppedForBudget,
    droppedByK,
    remainingTokens: remaining,
  };
}

// ---------------------------------------------------------------------------
// Arm seam (baseline + injectable registry for bind55)
// ---------------------------------------------------------------------------

export type ArmRunStatus = "ok" | "nothing_known" | "timeout" | "error";

export interface ArmQueryBudget {
  k: number;
  maxTokens: number;
  readerLimit: number;
}

export interface ArmExecutionContext {
  input: DecisionInput;
  run: ScheduledQueryRun;
  baseId: string;
  workload: "routine" | "hard";
  replicate: number;
  budget: ArmQueryBudget;
  cache: Map<string, unknown>;
  recall: (request: RecallRequestLike) => Promise<RecallResponseLike>;
  recallRequest: (overrides?: Partial<RecallRequestLike>) => RecallRequestLike;
  pack: (
    items: readonly RecallItemLike[],
    options?: { k?: number; queryTokens?: number; maxInputTokens?: number },
  ) => PackResult;
}

export interface ArmRunResult {
  packedItems?: PackedItem[];
  candidate?: DecisionCandidate;
  status?: ArmRunStatus;
  candidateIds?: string[];
  calls?: number;
  retries?: number;
  outputTokens?: number;
  queryInputTokens?: number;
  truncated?: boolean;
  contentTruncated?: boolean;
  droppedForBudget?: number;
  droppedByK?: number;
  candidateCount?: number;
  extra?: Record<string, unknown>;
}

export interface DecisionCostArm {
  id: string;
  route?: RouteId;
  lever: string;
  description?: string;
  status?: "measured" | "unavailable" | "not_wired";
  unavailableReason?: string;
  /** False for an injected product arm that does not call ordinary recall. */
  usesOrdinaryRecall?: boolean;
  /** Optional arm-specific cached backend builder (e.g. real W52 resolution). */
  createBackend?: (
    input: DecisionInput,
    budget: ArmQueryBudget,
  ) => BuiltRecallBackend | Promise<BuiltRecallBackend>;
  execute?: (context: ArmExecutionContext) => ArmRunResult | Promise<ArmRunResult>;
}

export class DecisionCostArmRegistry {
  private readonly arms = new Map<string, DecisionCostArm>();

  constructor(arms: readonly DecisionCostArm[] = []) {
    for (const arm of arms) this.register(arm);
  }

  register(arm: DecisionCostArm, options: { replace?: boolean } = {}): this {
    if (!arm || typeof arm.id !== "string" || arm.id.trim().length === 0) {
      throw new Error("decision-cost arm requires a non-empty id");
    }
    if (this.arms.has(arm.id) && options.replace !== true) {
      throw new Error(`duplicate decision-cost arm "${arm.id}"`);
    }
    this.arms.set(arm.id, { ...arm, route: arm.route ?? "cpu" });
    return this;
  }

  override(arm: DecisionCostArm): this {
    return this.register(arm, { replace: true });
  }

  get(id: string): DecisionCostArm | undefined {
    return this.arms.get(id);
  }

  has(id: string): boolean {
    return this.arms.has(id);
  }

  list(): DecisionCostArm[] {
    const canonical = ARM_IDS.filter((id) => this.arms.has(id)).map(
      (id) => this.arms.get(id) as DecisionCostArm,
    );
    const extras = [...this.arms.values()].filter(
      (arm) => !(ARM_IDS as readonly string[]).includes(arm.id),
    );
    return [...canonical, ...extras];
  }

  ids(): string[] {
    return this.list().map((arm) => arm.id);
  }

  clone(): DecisionCostArmRegistry {
    return new DecisionCostArmRegistry(this.list());
  }
}

export function isUnavailableArm(arm: DecisionCostArm | undefined): boolean {
  return (
    arm === undefined ||
    arm.status === "unavailable" ||
    arm.status === "not_wired" ||
    typeof arm.execute !== "function"
  );
}

const ROLE_PRIORITY = ["default", "grant", "request", "context", "deny", "revoke", "other"] as const;

function recallRequestFor(input: DecisionInput, budget: ArmQueryBudget): RecallRequestLike {
  return {
    ...(input.scopes.length === 1
      ? { scopeId: input.scopes[0] }
      : { scopeIds: [...input.scopes] }),
    query: input.query,
    k: budget.k,
    maxTokens: budget.maxTokens,
    asOfValid: input.asOfValid,
    asOfRecorded: input.asOfRecorded,
  };
}

function docRoleMap(input: DecisionInput): Map<string, string> {
  return new Map(input.documents.map((doc) => [doc.id, doc.role]));
}

function fixedRoleQuotas(presentRoles: readonly string[], totalSlots: number): Record<string, number> {
  const quotas: Record<string, number> = {};
  if (presentRoles.length === 0) return quotas;
  const normalized: string[] = ROLE_PRIORITY.filter((role) => presentRoles.includes(role));
  for (const role of presentRoles) if (!normalized.includes(role)) normalized.push(role);
  const base = Math.floor(totalSlots / normalized.length);
  let remainder = totalSlots - base * normalized.length;
  for (const role of normalized) {
    quotas[role] = base + (remainder > 0 ? 1 : 0);
    if (remainder > 0) remainder -= 1;
  }
  return quotas;
}

function candidateFromPacked(
  armId: string,
  status: ArmRunStatus,
  packedItems: readonly PackedItem[],
  candidateIds: readonly string[] | undefined,
  input: DecisionInput,
): DecisionCandidate {
  if (status === "timeout" || status === "error") {
    return {
      adapter: armId,
      status: "error",
      state: "error",
      reason: status,
      instruction: false,
      raw: { error: status },
    };
  }
  const response: OrdinaryRecallResponseLike = {
    status: status === "nothing_known" ? "nothing_known" : "ok",
    items: packedItems.map((item) => ({
      id: item.id,
      type: "evidence",
      ...(item.scopeId !== undefined ? { scopeId: item.scopeId } : {}),
      content: item.content,
      ...(item.sourceUri !== undefined ? { sourceUri: item.sourceUri } : {}),
    })),
    instruction: false,
    ...(candidateIds !== undefined ? { candidateIds: [...candidateIds] } : {}),
  };
  const candidate = ordinaryRecallResponseToCandidate(response);
  return {
    ...candidate,
    adapter: armId,
    // A retrieval-only CPU arm never invents resolution state; only an
    // injected product arm supplies a resolution candidate directly.
    state: "unavailable",
    subject: undefined,
    ...(candidateIds !== undefined ? { candidateIds: [...candidateIds] } : {}),
  };
}

const merged5Arm: DecisionCostArm = {
  id: "merged5",
  route: "cpu",
  lever: "baseline_merged_top5",
  description: "Ordinary recall merged top five at identical output budget (baseline).",
  status: "measured",
  execute: async (ctx) => {
    const response = await ctx.recall(
      ctx.recallRequest({ k: ctx.budget.k, maxTokens: ctx.budget.maxTokens }),
    );
    const queryTokens = measureTokens(ctx.input.query);
    const packed = ctx.pack(response.items, { k: ctx.budget.k, queryTokens });
    return {
      packedItems: packed.packedItems,
      status: response.status === "nothing_known" ? "nothing_known" : "ok",
      candidateIds: Array.isArray(response.candidateIds) ? response.candidateIds : undefined,
      calls: 1,
      queryInputTokens: queryTokens,
      truncated: packed.truncated,
      contentTruncated: packed.contentTruncated,
      droppedForBudget: packed.droppedForBudget,
      droppedByK: packed.droppedByK,
      candidateCount: response.items.length,
    };
  },
};

const fixedAllocationArm: DecisionCostArm = {
  id: "fixed_allocation",
  route: "cpu",
  lever: "source_reservation_fixed_allocation",
  description:
    "Fixed source-class slot reservation (1 slot per present source class, remainder by fixed priority) over the same bounded pool.",
  status: "measured",
  execute: async (ctx) => {
    const poolK = 20;
    const response = await ctx.recall(
      ctx.recallRequest({ k: poolK, maxTokens: ctx.budget.maxTokens }),
    );
    const roleOf = docRoleMap(ctx.input);
    const presentRoles = [...new Set(ctx.input.documents.map((doc) => doc.role))];
    const quotas = fixedRoleQuotas(presentRoles, ctx.budget.k);
    const used = new Set<string>();
    const selected: RecallItemLike[] = [];
    for (const role of ROLE_PRIORITY) {
      const quota = quotas[role] ?? 0;
      if (quota <= 0) continue;
      let taken = 0;
      for (const item of response.items) {
        if (used.has(item.id)) continue;
        if ((roleOf.get(item.id) ?? "other") !== role) continue;
        selected.push(item);
        used.add(item.id);
        taken += 1;
        if (taken >= quota) break;
      }
    }
    for (const item of response.items) {
      if (selected.length >= ctx.budget.k) break;
      if (used.has(item.id)) continue;
      selected.push(item);
      used.add(item.id);
    }
    const ordered = response.items.filter((item) => used.has(item.id));
    const queryTokens = measureTokens(ctx.input.query);
    const packed = ctx.pack(ordered, { k: ctx.budget.k, queryTokens });
    const poolIds = response.items.map((item) => item.id);
    return {
      packedItems: packed.packedItems,
      status: response.status === "nothing_known" ? "nothing_known" : "ok",
      candidateIds: poolIds,
      calls: 1,
      queryInputTokens: queryTokens,
      truncated: packed.truncated,
      contentTruncated: packed.contentTruncated,
      droppedForBudget: packed.droppedForBudget,
      droppedByK: packed.droppedByK,
      candidateCount: response.items.length,
      extra: { quotas, presentRoles },
    };
  },
};

const top20Repacked5Arm: DecisionCostArm = {
  id: "top20_repacked5",
  route: "cpu",
  lever: "additional_candidates_repack",
  description: "Retrieve top twenty candidates at the same request budget and repack five into the reader.",
  status: "measured",
  execute: async (ctx) => {
    const response = await ctx.recall(
      ctx.recallRequest({ k: 20, maxTokens: ctx.budget.maxTokens }),
    );
    const distinct: RecallItemLike[] = [];
    const seen = new Set<string>();
    for (const item of response.items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      distinct.push(item);
    }
    const selected = distinct.slice(0, ctx.budget.k);
    const queryTokens = measureTokens(ctx.input.query);
    const packed = ctx.pack(selected, { k: ctx.budget.k, queryTokens });
    return {
      packedItems: packed.packedItems,
      status: response.status === "nothing_known" ? "nothing_known" : "ok",
      candidateIds: distinct.map((item) => item.id),
      calls: 1,
      queryInputTokens: queryTokens,
      truncated: packed.truncated,
      contentTruncated: packed.contentTruncated,
      droppedForBudget: packed.droppedForBudget,
      droppedByK: Math.max(0, distinct.length - ctx.budget.k),
      candidateCount: distinct.length,
    };
  },
};

const exactFollowupArm: DecisionCostArm = {
  id: "exact_followup",
  route: "cpu",
  lever: "exact_reference_follow_up",
  description:
    "Follow exact document references (target/ref mentions/reverse targets) with bounded exact-reference recall queries, displacing the lowest-ranked baseline slots.",
  status: "measured",
  execute: async (ctx) => {
    const response = await ctx.recall(
      ctx.recallRequest({ k: ctx.budget.k, maxTokens: ctx.budget.maxTokens }),
    );
    const baseItems = response.items;
    const docById = new Map(ctx.input.documents.map((doc) => [doc.id, doc]));
    const refToDoc = new Map(ctx.input.documents.map((doc) => [doc.ref, doc]));
    const followed = new Set<string>();
    const followupRefs: string[] = [];
    const addRef = (ref: unknown): void => {
      if (typeof ref !== "string" || ref.length === 0 || followed.has(ref)) return;
      const doc = refToDoc.get(ref);
      if (!doc) return;
      if (baseItems.some((item) => item.id === doc.id)) return;
      followed.add(ref);
      followupRefs.push(ref);
    };
    for (const item of baseItems) {
      const doc = docById.get(item.id);
      if (doc && typeof doc.target === "string") addRef(doc.target);
      if (typeof item.sourceUri === "string") addRef(item.sourceUri);
      const content = typeof item.content === "string" ? item.content : "";
      for (const candidate of ctx.input.documents) {
        if (candidate.ref && content.includes(candidate.ref)) addRef(candidate.ref);
        if (doc?.ref && candidate.target === doc.ref) addRef(candidate.ref);
      }
      if (followupRefs.length >= 2) break;
    }
    const refs = followupRefs.slice(0, 2);
    const followupItems: RecallItemLike[] = [];
    let queryTokens = measureTokens(ctx.input.query);
    let calls = 1;
    for (const ref of refs) {
      calls += 1;
      queryTokens += measureTokens(ref);
      const fresp = await ctx.recall(
        ctx.recallRequest({ query: ref, k: 2, maxTokens: ctx.budget.maxTokens }),
      );
      const targetDoc = refToDoc.get(ref);
      const match =
        fresp.items.find((item) => targetDoc !== undefined && item.id === targetDoc.id) ??
        fresp.items.find((item) => docById.get(item.id)?.ref === ref) ??
        fresp.items[0];
      if (
        match &&
        !baseItems.some((item) => item.id === match.id) &&
        !followupItems.some((item) => item.id === match.id)
      ) {
        followupItems.push(match);
      }
    }
    const keepBase = Math.max(0, ctx.budget.k - followupItems.length);
    const selected: RecallItemLike[] = [];
    const seen = new Set<string>();
    for (const item of [...baseItems.slice(0, keepBase), ...followupItems]) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      selected.push(item);
    }
    const packed = ctx.pack(selected.slice(0, ctx.budget.k), {
      k: ctx.budget.k,
      queryTokens,
    });
    return {
      packedItems: packed.packedItems,
      status: response.status === "nothing_known" ? "nothing_known" : "ok",
      calls,
      queryInputTokens: queryTokens,
      truncated: packed.truncated,
      contentTruncated: packed.contentTruncated,
      droppedForBudget: packed.droppedForBudget,
      droppedByK: packed.droppedByK,
      candidateCount: baseItems.length + followupItems.length,
      extra: { followedRefs: refs, followedCount: refs.length },
    };
  },
};

const focusedSearchArm: DecisionCostArm = {
  id: "focused_search",
  route: "cpu",
  lever: "focused_second_search",
  description:
    "Second focused recall query on the authorized subject+query, merged with baseline by reciprocal rank under the same budget.",
  status: "measured",
  execute: async (ctx) => {
    const baseResp = await ctx.recall(
      ctx.recallRequest({ k: ctx.budget.k, maxTokens: ctx.budget.maxTokens }),
    );
    const focusedQuery = `${ctx.input.subject} ${ctx.input.query}`;
    const focusedResp = await ctx.recall(
      ctx.recallRequest({ query: focusedQuery, k: ctx.budget.k, maxTokens: ctx.budget.maxTokens }),
    );
    const itemsById = new Map<string, RecallItemLike>();
    const firstOrder = new Map<string, number>();
    const score = new Map<string, number>();
    const add = (items: readonly RecallItemLike[]): void => {
      items.forEach((item, rank) => {
        if (!itemsById.has(item.id)) {
          itemsById.set(item.id, item);
          firstOrder.set(item.id, firstOrder.size);
        }
        score.set(item.id, (score.get(item.id) ?? 0) + 1 / (60 + rank + 1));
      });
    };
    add(baseResp.items);
    add(focusedResp.items);
    const merged = [...itemsById.values()]
      .map((item) => ({
        item,
        score: score.get(item.id) ?? 0,
        order: firstOrder.get(item.id) ?? 0,
      }))
      .sort((left, right) => right.score - left.score || left.order - right.order)
      .map((entry) => entry.item);
    const queryTokens = measureTokens(ctx.input.query) + measureTokens(focusedQuery);
    const packed = ctx.pack(merged, { k: ctx.budget.k, queryTokens });
    return {
      packedItems: packed.packedItems,
      status:
        baseResp.status === "nothing_known" && focusedResp.status === "nothing_known"
          ? "nothing_known"
          : "ok",
      calls: 2,
      queryInputTokens: queryTokens,
      truncated: packed.truncated,
      contentTruncated: packed.contentTruncated,
      droppedForBudget: packed.droppedForBudget,
      droppedByK: packed.droppedByK,
      candidateCount: merged.length,
      extra: { focusedQueryTokens: measureTokens(focusedQuery) },
    };
  },
};

/**
 * Real W52 resolution backend for the decision-cost `resolution` arm. Built
 * once per warm cache namespace (and once per cold replicate) from the frozen
 * input using the real `CortexEngine.recall({ resolution })` path in
 * `evals/decision-support/src/adapters.ts`; repeated calls under the same
 * schedule cache reuse the computed signed resolution response.
 */
export async function createCortexResolutionRecallBackend(
  input: DecisionInput,
  budget: Pick<ArmQueryBudget, "k" | "maxTokens"> = { k: 5, maxTokens: 4096 },
): Promise<BuiltRecallBackend> {
  const t0 = performance.now();
  const fixtureK = Number.isFinite(input.k) && input.k > 0 ? Math.trunc(input.k) : budget.k;
  const fixtureMaxTokens =
    Number.isFinite(input.maxTokens) && input.maxTokens >= 0
      ? Math.trunc(input.maxTokens)
      : budget.maxTokens;
  const effectiveInput: DecisionInput = {
    ...input,
    // Honor the fixture's own narrow constraint while never exceeding the
    // arm's budget: uniform ablation limits must not widen a truncation case.
    k: Math.max(1, Math.min(fixtureK, budget.k)),
    maxTokens: Math.max(0, Math.min(fixtureMaxTokens, budget.maxTokens)),
  };
  let rawResponse: ResolutionResponseLike | undefined;
  let buildError: string | undefined;
  try {
    rawResponse = await createCortexResolutionBackend(effectiveInput);
  } catch (error) {
    buildError = error instanceof Error ? error.message : String(error);
  }
  const wallMs = Math.max(0, performance.now() - t0);
  const docTokens = input.documents.reduce(
    (total, doc) => total + measureTokens(doc.text),
    0,
  );
  return {
    build: {
      initialLoadMs: 0,
      indexingMs: wallMs,
      enrichmentMs: 0,
      initialLoadCalls: 1,
      indexingCalls: input.documents.length,
      docTokens,
      docCount: input.documents.length,
    },
    recall: async () => {
      if (rawResponse === undefined) {
        throw new Error(buildError ?? "W52 resolution backend failed to build");
      }
      return rawResponse as unknown as RecallResponseLike;
    },
  };
}

const resolutionArm: DecisionCostArm = {
  id: "resolution",
  route: "cpu",
  lever: "full_resolution_product",
  description:
    "Real W52 full resolution product via CortexEngine.recall({ resolution }) with signed decision statements, approvals and register coverage (basis/alternatives/conclusion), packed under the same measured reader budget.",
  status: "measured",
  usesOrdinaryRecall: true,
  createBackend: (input, budget) =>
    createCortexResolutionRecallBackend(input, budget),
  execute: async (ctx) => {
    const response = (await ctx.recall(
      ctx.recallRequest({ k: ctx.budget.k, maxTokens: ctx.budget.maxTokens }),
    )) as unknown as ResolutionResponseLike;
    const candidate = adaptResolutionResponse(ctx.input, response);
    const items = (Array.isArray(response.items)
      ? response.items
      : []) as unknown as RecallItemLike[];
    const queryTokens = measureTokens(ctx.input.query);
    const packed = ctx.pack(items, {
      k: ctx.budget.k,
      queryTokens,
    });
    return {
      packedItems: packed.packedItems,
      candidate,
      status: response.status === "nothing_known" ? "nothing_known" : "ok",
      ...(candidate.candidateIds !== undefined
        ? { candidateIds: [...candidate.candidateIds] }
        : {}),
      calls: 1,
      queryInputTokens: queryTokens,
      truncated: packed.truncated,
      contentTruncated: packed.contentTruncated,
      droppedForBudget: packed.droppedForBudget,
      droppedByK: packed.droppedByK,
      candidateCount: items.length,
      extra: {
        resolutionState: candidate.state,
        resolutionReason: candidate.reason,
        resolutionAction: candidate.action,
        selectedIds: candidate.selectedIds ?? [],
      },
    };
  },
};

export function createBaselineArmRegistry(): DecisionCostArmRegistry {
  return new DecisionCostArmRegistry([
    merged5Arm,
    fixedAllocationArm,
    top20Repacked5Arm,
    exactFollowupArm,
    focusedSearchArm,
    resolutionArm,
  ]);
}

// ---------------------------------------------------------------------------
// Workload selection and q55 schedule
// ---------------------------------------------------------------------------

export interface WorkloadQuestion {
  input: DecisionInput;
  workload: "routine" | "hard";
}

export interface WorkloadQuery extends ScheduleQuery {
  baseId: string;
  workload: "routine" | "hard";
  replicate: number;
}

export interface WorkloadSelection {
  questions: WorkloadQuestion[];
  routine: DecisionInput[];
  hard: DecisionInput[];
  quick: boolean;
  routinePairs: number;
  hardQuestions: number;
}

export function selectWorkload(
  corpus: LoadedFixtureCorpus,
  options: { quick?: boolean; quickRoutinePairs?: number; quickHardQuestions?: number } = {},
): WorkloadSelection {
  const pairSet = corpus.sets.find((set) => set.name === "pairs");
  const edgeSet = corpus.sets.find((set) => set.name === "edges");
  const routineAll = [...(pairSet?.inputs ?? corpus.inputs.filter((input) => input.pairId !== undefined))].sort(
    (left, right) => left.id.localeCompare(right.id),
  );
  const hardAll = [...(edgeSet?.inputs ?? corpus.inputs.filter((input) => input.pairId === undefined))].sort(
    (left, right) => left.id.localeCompare(right.id),
  );
  const quick = options.quick === true;
  let routine = routineAll;
  let hard = hardAll;
  if (quick) {
    const pairLimit = options.quickRoutinePairs ?? DEFAULT_QUICK_ROUTINE_PAIRS;
    const edgeLimit = options.quickHardQuestions ?? DEFAULT_QUICK_HARD_QUESTIONS;
    const pairIds = [...new Set(routineAll.map((input) => input.pairId ?? input.id))].slice(0, pairLimit);
    routine = routineAll.filter((input) => pairIds.includes(input.pairId ?? input.id));
    hard = hardAll.slice(0, edgeLimit);
  }
  const questions: WorkloadQuestion[] = [
    ...routine.map((input) => ({ input, workload: "routine" as const })),
    ...hard.map((input) => ({ input, workload: "hard" as const })),
  ];
  const routinePairs = new Set(routine.map((input) => input.pairId ?? input.id)).size;
  return {
    questions,
    routine,
    hard,
    quick,
    routinePairs,
    hardQuestions: hard.length,
  };
}

export function buildDecisionCostSchedule(
  questions: readonly WorkloadQuestion[],
  options: {
    arms?: readonly string[];
    seed?: number;
    warmupsPerArm?: number;
    routineWarmReplicates?: number;
    hardWarmReplicates?: number;
    routineColdReplicates?: number;
    hardColdReplicates?: number;
  } = {},
): { schedule: PairedQuerySchedule; queries: WorkloadQuery[] } {
  const arms = [...(options.arms ?? ARM_IDS)];
  const routineWarm = options.routineWarmReplicates ?? FROZEN_WORKLOAD55.routine.warmReplicates;
  const hardWarm = options.hardWarmReplicates ?? FROZEN_WORKLOAD55.hard.warmReplicates;
  const routineCold = options.routineColdReplicates ?? FROZEN_WORKLOAD55.routine.coldReplicates;
  const hardCold = options.hardColdReplicates ?? FROZEN_WORKLOAD55.hard.coldReplicates;
  const queries: WorkloadQuery[] = [];
  for (const question of questions) {
    const baseId = question.input.id;
    const pairBase =
      question.workload === "routine" ? (question.input.pairId ?? baseId) : baseId;
    const difficulty = question.workload === "routine" ? "easy" : "hard";
    const warmReps = question.workload === "routine" ? routineWarm : hardWarm;
    const coldReps = question.workload === "routine" ? routineCold : hardCold;
    for (let replicate = 0; replicate < warmReps; replicate += 1) {
      queries.push({
        id: `${baseId}@warm-r${replicate}`,
        pairId: `${pairBase}@warm-r${replicate}`,
        temperature: "warm",
        difficulty,
        baseId,
        workload: question.workload,
        replicate,
      });
    }
    for (let replicate = 0; replicate < coldReps; replicate += 1) {
      queries.push({
        id: `${baseId}@cold-r${replicate}`,
        pairId: `${pairBase}@cold-r${replicate}`,
        temperature: "cold",
        difficulty,
        baseId,
        workload: question.workload,
        replicate,
      });
    }
  }
  const schedule = buildPairedQuerySchedule(queries, {
    arms,
    seed: options.seed ?? FROZEN_WORKLOAD55.timing.seed,
    warmupRuns: options.warmupsPerArm ?? FROZEN_WORKLOAD55.timing.warmupsPerArm,
    replicates: 1,
  });
  return { schedule, queries };
}

// ---------------------------------------------------------------------------
// Statistics helpers
// ---------------------------------------------------------------------------

function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 1) return sorted[0] as number;
  const rank = (sorted.length - 1) * fraction;
  const lower = Math.floor(rank);
  const upper = Math.ceil(rank);
  const low = sorted[lower] as number;
  const high = sorted[upper] as number;
  if (lower === upper) return low;
  return low + (high - low) * (rank - lower);
}

export function latencyStats(samples: readonly number[]): LatencyStats {
  const count = samples.length;
  if (count === 0) return { count: 0 };
  const sorted = [...samples].sort((left, right) => left - right);
  const sum = sorted.reduce((total, value) => total + value, 0);
  return {
    count,
    minMs: sorted[0] as number,
    medianMs: percentile(sorted, 0.5),
    p95Ms: percentile(sorted, 0.95),
    maxMs: sorted[count - 1] as number,
    meanMs: sum / count,
  };
}

function emptyPhases(): Record<ResourcePhase, PhaseMeasurement> {
  const phase = (): PhaseMeasurement => ({
    elapsedMs: 0,
    inputTokens: 0,
    outputTokens: 0,
    computeMs: 0,
    calls: 0,
  });
  return {
    initialLoad: phase(),
    indexing: phase(),
    enrichment: phase(),
    search: phase(),
    rerank: phase(),
    generation: phase(),
    retries: phase(),
    maintenance: phase(),
  };
}

function addPhase(target: PhaseMeasurement, delta: Partial<PhaseMeasurement>): void {
  target.elapsedMs += delta.elapsedMs ?? 0;
  target.inputTokens += delta.inputTokens ?? 0;
  target.outputTokens += delta.outputTokens ?? 0;
  target.computeMs += delta.computeMs ?? 0;
  target.calls += delta.calls ?? 0;
}

function sumQuantities(phases: Record<ResourcePhase, PhaseMeasurement>): {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  computeMs: number;
  computeSeconds: number;
  retries: number;
} {
  let inputTokens = 0;
  let outputTokens = 0;
  let computeMs = 0;
  for (const phase of Object.values(phases)) {
    inputTokens += phase.inputTokens;
    outputTokens += phase.outputTokens;
    computeMs += phase.computeMs;
  }
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    computeMs,
    computeSeconds: computeMs / 1000,
    retries: phases.retries.calls,
  };
}

// ---------------------------------------------------------------------------
// Run observations and arm evaluation
// ---------------------------------------------------------------------------

interface RunObservation {
  runId: string;
  runIndex: number;
  arm: string;
  baseId: string;
  workload: "routine" | "hard";
  temperature: TaskMode;
  replicate: number;
  phase: "warmup" | "measure";
  cacheNamespace: string;
  cacheMode: "reuse" | "reset";
  cacheHit: boolean;
  cacheMapId: number;
  latencyMs: number;
  executeMs: number;
  buildMs: number;
  rssMb: number;
  status: ArmRunStatus;
  packedItems: PackedItem[];
  candidate: DecisionCandidate;
  measuredInputTokens: number;
  queryTokens: number;
  contentTokens: number;
  truncated: boolean;
  contentTruncated: boolean;
  droppedForBudget: number;
  droppedByK: number;
  candidateIds?: string[];
  calls: number;
  retries: number;
  outputTokens: number;
  error?: string;
}

interface ArmState {
  arm: DecisionCostArm;
  phases: Record<ResourcePhase, PhaseMeasurement>;
  observations: RunObservation[];
  warmHits: number;
  warmMisses: number;
  coldResets: number;
  coldResetMs: number;
  coldResetDocTokens: number;
  warmNamespace?: string;
  warmNamespacesSeen: Set<string>;
  warmMapIds: Set<number>;
  coldMapIds: Set<number>;
  peakRssMb: number;
  peakContextTokens: number;
  setupBuilds: number;
  overBudgetRuns: number;
}

const cacheMapIds = new WeakMap<Map<string, unknown>, number>();
let nextCacheMapId = 1;
function cacheMapId(cache: Map<string, unknown>): number {
  let id = cacheMapIds.get(cache);
  if (id === undefined) {
    id = nextCacheMapId;
    nextCacheMapId += 1;
    cacheMapIds.set(cache, id);
  }
  return id;
}

function rssMb(): number {
  return process.memoryUsage().rss / (1024 * 1024);
}

function normalizeBuildTiming(
  backend: BuiltRecallBackend | undefined,
  wallMs: number,
): BackendBuildTiming {
  const build = backend?.build;
  if (!build || !Number.isFinite(build.initialLoadMs)) {
    return {
      initialLoadMs: wallMs,
      indexingMs: 0,
      enrichmentMs: 0,
      initialLoadCalls: 1,
      indexingCalls: 0,
      docTokens: 0,
      docCount: 0,
    };
  }
  return {
    initialLoadMs: Math.max(0, build.initialLoadMs),
    indexingMs: Math.max(0, build.indexingMs),
    enrichmentMs: Math.max(0, build.enrichmentMs),
    initialLoadCalls: Math.max(0, Math.trunc(build.initialLoadCalls)),
    indexingCalls: Math.max(0, Math.trunc(build.indexingCalls)),
    docTokens: Math.max(0, Math.trunc(build.docTokens)),
    docCount: Math.max(0, Math.trunc(build.docCount)),
  };
}

function derivePackedFromCandidate(
  candidate: DecisionCandidate | undefined,
  input: DecisionInput,
): PackedItem[] {
  if (!candidate) return [];
  const docRole = docRoleMap(input);
  const raw: Array<{ id: string; scopeId?: string; content: string }> = [];
  if (Array.isArray(candidate.items)) {
    for (const item of candidate.items as unknown[]) {
      if (typeof item !== "object" || item === null) continue;
      const record = item as Record<string, unknown>;
      const id =
        typeof record.id === "string"
          ? record.id
          : typeof record.documentId === "string"
            ? record.documentId
            : undefined;
      const content =
        typeof record.content === "string"
          ? record.content
          : typeof record.quote === "string"
            ? record.quote
            : typeof record.text === "string"
              ? record.text
              : "";
      if (!id) continue;
      raw.push({
        id,
        ...(typeof record.scopeId === "string" ? { scopeId: record.scopeId } : {}),
        content,
      });
    }
  }
  if (raw.length === 0 && Array.isArray(candidate.spans)) {
    for (const span of candidate.spans as unknown[]) {
      if (typeof span !== "object" || span === null) continue;
      const record = span as Record<string, unknown>;
      const id =
        typeof record.documentId === "string"
          ? record.documentId
          : typeof record.evidenceId === "string"
            ? record.evidenceId
            : undefined;
      const content =
        typeof record.quote === "string"
          ? record.quote
          : typeof record.content === "string"
            ? record.content
            : typeof record.text === "string"
              ? record.text
              : "";
      if (!id) continue;
      raw.push({
        id,
        ...(typeof record.scopeId === "string" ? { scopeId: record.scopeId } : {}),
        content,
      });
    }
  }
  const seen = new Set<string>();
  const packed: PackedItem[] = [];
  for (const item of raw) {
    const key = `${item.scopeId ?? ""}\u0000${item.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const tokens = measureTokens(item.content);
    packed.push({
      id: item.id,
      ...(item.scopeId !== undefined ? { scopeId: item.scopeId } : {}),
      content: item.content,
      tokens,
      ...(docRole.has(item.id) ? { role: docRole.get(item.id) } : {}),
    });
  }
  return packed;
}

async function executeArmWithTimeout(
  arm: DecisionCostArm,
  context: ArmExecutionContext,
  timeoutMs: number,
): Promise<{ result: ArmRunResult; status: ArmRunStatus; error?: string }> {
  if (typeof arm.execute !== "function") {
    return { result: {}, status: "error", error: "arm has no execute function" };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeoutPromise = new Promise<"__timeout__">((resolveTimeout) => {
      timer = setTimeout(() => resolveTimeout("__timeout__"), Math.max(1, timeoutMs));
    });
    const execution = Promise.resolve()
      .then(() => (arm.execute as NonNullable<DecisionCostArm["execute"]>)(context))
      .then((result) => ({ kind: "result" as const, result }))
      .catch((error: unknown) => ({ kind: "error" as const, error }));
    const raced = await Promise.race([execution, timeoutPromise]);
    if (raced === "__timeout__") {
      return { result: {}, status: "timeout", error: "timeout" };
    }
    if (raced.kind === "error") {
      return {
        result: {},
        status: "error",
        error: raced.error instanceof Error ? raced.error.message : String(raced.error),
      };
    }
    const result = raced.result ?? {};
    const status: ArmRunStatus =
      result.status === "timeout" || result.status === "error"
        ? result.status
        : result.status === "nothing_known"
          ? "nothing_known"
          : "ok";
    return { result, status };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

interface EvaluationOptions {
  questions: readonly WorkloadQuestion[];
  questionsById: ReadonlyMap<string, DecisionInput>;
  labelsById: ReadonlyMap<string, DecisionLabel>;
  schedule: PairedQuerySchedule;
  queries: readonly WorkloadQuery[];
  registry: DecisionCostArmRegistry;
  backendFactory: RecallBackendFactory;
  budget: ArmQueryBudget;
  timeoutMs: number;
  rates?: MeterRates;
  rateProvenance?: string;
  diskBytes: number;
}

interface ArmReport {
  arm: string;
  route: RouteId;
  lever: string;
  description?: string;
  status: "measured" | "unavailable";
  reason?: string;
  detail?: string;
  measured: boolean;
  measuredRuns: number;
  warmupRunsExecuted: number;
  schedule: Record<string, unknown> | null;
  quality: Record<string, unknown> | null;
  latency: Record<string, unknown> | null;
  spanAccounting: Record<string, unknown> | null;
  packing: Record<string, unknown> | null;
  resources: ResourceSnapshot | null;
  phases: Record<string, PhaseMeasurement> | null;
  quantities: Record<string, unknown> | null;
  accounting: ResourceAccountingReport | null;
  cost: Record<string, unknown> | null;
  costPerCorrectAnswer: number | null;
  latencySplit?: DecisionCostLatencySplit;
  triage?: DecisionCostRunsTriage;
}

interface BudgetEvaluation {
  budget: ArmQueryBudget;
  arms: ArmReport[];
  comparisons: Record<string, unknown>;
  routes: Record<string, unknown>;
  processPeakRssMb: number;
  scheduleSummary: Record<string, unknown>;
  cacheIsolation: Record<string, unknown>;
  latencySplit: DecisionCostLatencySplit;
  rssTriage: PerArmRssReport;
  triage: DecisionCostRunsTriage;
  usd: DecisionCostUsdResult;
}

function requiredSpanEntries(
  score: DecisionCaseScore,
  label: DecisionLabel,
): Array<{
  key: string;
  role: string;
  documentId: string;
  quote: string;
  matched: boolean;
}> {
  const entries: Array<{
    key: string;
    role: string;
    documentId: string;
    quote: string;
    matched: boolean;
  }> = [];
  label.required.forEach((collection, collectionIndex) => {
    const stageCollection = score.retrieval.visible.collections[collectionIndex];
    collection.forEach((span, spanIndex) => {
      const stageSpan = stageCollection?.spans[spanIndex];
      entries.push({
        key: `${span.documentId}\u0000${span.quote}`,
        role: span.role,
        documentId: span.documentId,
        quote: span.quote,
        matched: stageSpan?.matched === true,
      });
    });
  });
  return entries;
}

function buildSpanAccounting(
  questions: readonly WorkloadQuestion[],
  scoresById: ReadonlyMap<string, DecisionCaseScore>,
  labelsById: ReadonlyMap<string, DecisionLabel>,
  baselineScoresById: ReadonlyMap<string, DecisionCaseScore> | undefined,
  budget: ArmQueryBudget,
): Record<string, unknown> {
  let totalSpans = 0;
  let survivedSpans = 0;
  const byWorkload: Record<string, { total: number; survived: number; failed: number }> = {
    routine: { total: 0, survived: 0, failed: 0 },
    hard: { total: 0, survived: 0, failed: 0 },
  };
  const byRole: Record<string, { total: number; survived: number; failed: number }> = {};
  let collectionsTotal = 0;
  let collectionsCovered = 0;
  const collectionsByWorkload: Record<string, { total: number; covered: number }> = {
    routine: { total: 0, covered: 0 },
    hard: { total: 0, covered: 0 },
  };
  const recoveredSpans: Array<Record<string, unknown>> = [];
  const displacedSpans: Array<Record<string, unknown>> = [];
  const recoveredByRole: Record<string, number> = {};
  const displacedByRole: Record<string, number> = {};
  const recoveredByWorkload: Record<string, number> = { routine: 0, hard: 0 };
  const displacedByWorkload: Record<string, number> = { routine: 0, hard: 0 };
  const recoveredDocuments = new Set<string>();
  const displacedDocuments = new Set<string>();
  for (const question of questions) {
    const input = question.input;
    const label = labelsById.get(input.id);
    const score = scoresById.get(input.id);
    if (!label || !score) continue;
    const baselineScore = baselineScoresById?.get(input.id);
    const entries = requiredSpanEntries(score, label);
    const baselineEntries = baselineScore ? requiredSpanEntries(baselineScore, label) : entries;
    totalSpans += entries.length;
    collectionsTotal += label.required.length;
    if (score.retrieval.visible.covered) {
      collectionsCovered += 1;
      collectionsByWorkload[question.workload]!.covered += 1;
    }
    collectionsByWorkload[question.workload]!.total += 1;
    const keys = new Map<string, (typeof entries)[number]>();
    const baselineKeys = new Map<string, (typeof baselineEntries)[number]>();
    for (const entry of entries) keys.set(entry.key, entry);
    for (const entry of baselineEntries) baselineKeys.set(entry.key, entry);
    for (const entry of entries) {
      if (entry.matched) {
        survivedSpans += 1;
        byWorkload[question.workload]!.survived += 1;
        if (!byRole[entry.role]) byRole[entry.role] = { total: 0, survived: 0, failed: 0 };
        byRole[entry.role]!.survived += 1;
      }
    }
    for (const entry of new Map(entries.map((e) => [e.key, e])).values()) {
      if (!byRole[entry.role]) byRole[entry.role] = { total: 0, survived: 0, failed: 0 };
      byRole[entry.role]!.total += 1;
    }
    for (const entry of entries) {
      byWorkload[question.workload]!.total += 1;
    }
    for (const entry of keys.values()) {
      if (!entry.matched) byRole[entry.role]!.failed += 1;
    }
    for (const entry of entries) {
      byWorkload[question.workload]!.failed = byWorkload[question.workload]!.total - byWorkload[question.workload]!.survived;
    }
    if (baselineScore) {
      const baselineSurvived = new Map<string, (typeof baselineEntries)[number]>();
      for (const entry of baselineEntries) {
        if (entry.matched) baselineSurvived.set(entry.key, entry);
      }
      const armSurvived = new Map<string, (typeof entries)[number]>();
      for (const entry of entries) {
        if (entry.matched) armSurvived.set(entry.key, entry);
      }
      for (const [key, entry] of armSurvived) {
        if (baselineSurvived.has(key)) continue;
        recoveredSpans.push({
          queryId: input.id,
          workload: question.workload,
          family: input.family,
          role: entry.role,
          documentId: entry.documentId,
          quote: entry.quote,
        });
        recoveredByRole[entry.role] = (recoveredByRole[entry.role] ?? 0) + 1;
        recoveredByWorkload[question.workload] = (recoveredByWorkload[question.workload] ?? 0) + 1;
        recoveredDocuments.add(entry.documentId);
      }
      for (const [key, entry] of baselineSurvived) {
        if (armSurvived.has(key)) continue;
        displacedSpans.push({
          queryId: input.id,
          workload: question.workload,
          family: input.family,
          role: entry.role,
          documentId: entry.documentId,
          quote: entry.quote,
        });
        displacedByRole[entry.role] = (displacedByRole[entry.role] ?? 0) + 1;
        displacedByWorkload[question.workload] = (displacedByWorkload[question.workload] ?? 0) + 1;
        displacedDocuments.add(entry.documentId);
      }
    }
  }
  for (const workload of ["routine", "hard"] as const) {
    byWorkload[workload]!.failed = byWorkload[workload]!.total - byWorkload[workload]!.survived;
  }
  return {
    readerLimit: budget.readerLimit,
    requiredSpans: {
      total: totalSpans,
      survived: survivedSpans,
      failed: totalSpans - survivedSpans,
      allRequiredSurvived: totalSpans === survivedSpans,
      byWorkload,
      byRole,
    },
    completeCollections: {
      total: collectionsTotal,
      covered: collectionsCovered,
      failed: collectionsTotal - collectionsCovered,
      byWorkload: collectionsByWorkload,
    },
    comparedToBaselineArm: "merged5",
    recoveredVsBaseline: {
      count: recoveredSpans.length,
      byRole: recoveredByRole,
      byWorkload: recoveredByWorkload,
      documents: [...recoveredDocuments].sort(),
      spans: recoveredSpans,
    },
    displacedVsBaseline: {
      count: displacedSpans.length,
      byRole: displacedByRole,
      byWorkload: displacedByWorkload,
      documents: [...displacedDocuments].sort(),
      spans: displacedSpans,
    },
  };
}

function classifyOutcome(
  label: DecisionLabel | undefined,
  score: DecisionCaseScore | undefined,
  status: ArmRunStatus,
): TaskOutcome {
  if (status === "timeout") return "timeout";
  if (status === "error") return "error";
  if (label?.state === "supported") {
    return score?.correct === true ? "supported_correct" : "supported_incorrect";
  }
  return "abstained";
}

function unitPricingSummary(report: ResourceAccountingReport): {
  complete: boolean;
  incompleteReasons: string[];
  rates: MeterRates | undefined;
  costs: ResourceAccountingReport["costs"];
  amortization: ResourceAccountingReport["amortization"];
  costPerAttempt: number | null;
  costPerCorrectAnswer: number | null;
  unamortizedCostPerCorrectAnswer: number | null;
} {
  return {
    complete: report.complete,
    incompleteReasons: [...report.incompleteReasons],
    rates: report.rates,
    costs: report.costs,
    amortization: report.amortization,
    costPerAttempt: report.costPerAttempt ?? null,
    costPerCorrectAnswer: report.costPerCorrectAnswer ?? null,
    unamortizedCostPerCorrectAnswer: report.unamortizedCostPerCorrectAnswer ?? null,
  };
}

async function evaluateBudget(options: EvaluationOptions): Promise<BudgetEvaluation> {
  const {
    questions,
    questionsById,
    labelsById,
    schedule,
    queries,
    registry,
    backendFactory,
    budget,
    timeoutMs,
    rates,
    rateProvenance,
    diskBytes,
  } = options;
  const validation = validatePairedQuerySchedule(schedule);
  if (!validation.ok) throw new Error(`invalid decision-cost schedule: ${validation.errors.join("; ")}`);

  const armIds = schedule.arms;
  const states = new Map<string, ArmState>();
  for (const armId of armIds) {
    const arm = registry.get(armId);
    if (arm && !isUnavailableArm(arm)) {
      states.set(armId, {
        arm,
        phases: emptyPhases(),
        observations: [],
        warmHits: 0,
        warmMisses: 0,
        coldResets: 0,
        coldResetMs: 0,
        coldResetDocTokens: 0,
        warmNamespacesSeen: new Set<string>(),
        warmMapIds: new Set<number>(),
        coldMapIds: new Set<number>(),
        peakRssMb: rssMb(),
        peakContextTokens: 0,
        setupBuilds: 0,
        overBudgetRuns: 0,
      });
    }
  }

  await runPairedQuerySchedule<WorkloadQuery, void>(schedule, queries, async (context) => {
    const arm = registry.get(context.run.arm);
    if (!arm || isUnavailableArm(arm)) return;
    const state = states.get(arm.id);
    if (!state) return;
    const query = context.query;
    const input = questionsById.get(query.baseId);
    if (!input) throw new Error(`missing input for scheduled query ${query.id}`);
    const cache = context.cache;
    const mapId = cacheMapId(cache);
    if (query.temperature === "warm") {
      state.warmMapIds.add(mapId);
      state.warmNamespacesSeen.add(context.run.cacheNamespace);
      if (state.warmNamespace === undefined) state.warmNamespace = context.run.cacheNamespace;
    } else {
      state.coldMapIds.add(mapId);
    }
    const cacheKey = `decision-cost:${arm.usesOrdinaryRecall === false ? "marker" : "backend"}:${query.baseId}`;
    const start = performance.now();
    let cacheHit = false;
    let backend: BuiltRecallBackend | undefined;
    let buildMs = 0;
    let buildTiming: BackendBuildTiming | undefined;
    const existing = cache.get(cacheKey);
    if (arm.usesOrdinaryRecall !== false) {
      if (existing !== undefined) {
        backend = existing as BuiltRecallBackend;
        cacheHit = true;
      } else {
        const b0 = performance.now();
        backend =
          arm.createBackend !== undefined
            ? await arm.createBackend(input, budget)
            : await backendFactory(input);
        buildMs = Math.max(0, performance.now() - b0);
        buildTiming = normalizeBuildTiming(backend, buildMs);
        cache.set(cacheKey, backend);
      }
      if (cacheHit) {
        if (query.temperature === "warm") state.warmHits += 1;
      } else if (query.temperature === "warm") {
        state.warmMisses += 1;
        state.setupBuilds += 1;
        addPhase(state.phases.initialLoad, {
          elapsedMs: buildTiming?.initialLoadMs ?? buildMs,
          computeMs: buildTiming?.initialLoadMs ?? buildMs,
          calls: buildTiming?.initialLoadCalls ?? 1,
        });
        addPhase(state.phases.indexing, {
          elapsedMs: buildTiming?.indexingMs ?? 0,
          inputTokens: buildTiming?.docTokens ?? 0,
          computeMs: buildTiming?.indexingMs ?? 0,
          calls: buildTiming?.indexingCalls ?? 0,
        });
        addPhase(state.phases.enrichment, {
          elapsedMs: buildTiming?.enrichmentMs ?? 0,
          computeMs: buildTiming?.enrichmentMs ?? 0,
          calls: 0,
        });
      } else {
        state.coldResets += 1;
        const totalBuildMs =
          (buildTiming?.initialLoadMs ?? 0) +
          (buildTiming?.indexingMs ?? 0) +
          (buildTiming?.enrichmentMs ?? 0);
        state.coldResetMs += totalBuildMs;
        state.coldResetDocTokens += buildTiming?.docTokens ?? 0;
        addPhase(state.phases.maintenance, {
          elapsedMs: totalBuildMs,
          inputTokens: buildTiming?.docTokens ?? 0,
          computeMs: totalBuildMs,
          calls: 1,
        });
      }
    } else {
      if (existing !== undefined) cacheHit = true;
      else cache.set(cacheKey, { arm: arm.id, baseId: query.baseId });
      if (query.temperature === "warm") {
        if (cacheHit) state.warmHits += 1;
        else state.warmMisses += 1;
      } else {
        state.coldResets += 1;
      }
    }
    let recallCalls = 0;
    const recall = async (request: RecallRequestLike): Promise<RecallResponseLike> => {
      if (!backend) {
        throw new Error(
          `arm "${arm.id}" called ordinary recall without a backend (set usesOrdinaryRecall or omit it)`,
        );
      }
      recallCalls += 1;
      return await backend.recall(request);
    };
    const baseRequest: RecallRequestLike = recallRequestFor(input, budget);
    const armContext: ArmExecutionContext = {
      input,
      run: context.run,
      baseId: query.baseId,
      workload: query.workload,
      replicate: query.replicate,
      budget,
      cache,
      recall,
      recallRequest: (overrides = {}) => ({ ...baseRequest, ...overrides }),
      pack: (items, packOptions = {}) =>
        packItems(items, {
          k: packOptions.k ?? budget.k,
          maxInputTokens: packOptions.maxInputTokens ?? budget.readerLimit,
          queryTokens:
            packOptions.queryTokens ?? measureTokens(input.query),
        }),
    };
    const executionStart = performance.now();
    const execution = await executeArmWithTimeout(arm, armContext, timeoutMs);
    const executeMs = Math.max(0, performance.now() - executionStart);
    const { result, status, error } = execution;
    const fallbackQueryTokens = measureTokens(input.query);
    const queryTokens = result.queryInputTokens ?? fallbackQueryTokens;
    let packedItems = result.packedItems ?? derivePackedFromCandidate(result.candidate, input);
    if (packedItems.length > budget.k) {
      const packedOverK = packItems(
        packedItems.map((item) => ({ ...item })),
        { k: budget.k, maxInputTokens: budget.readerLimit, queryTokens },
      );
      packedItems = packedOverK.packedItems;
    }
    const contentTokens = packedItems.reduce((total, item) => total + measureTokens(item.content), 0);
    const measuredInputTokens = queryTokens + contentTokens;
    const overBudget =
      measuredInputTokens > budget.readerLimit || packedItems.length > budget.k;
    if (overBudget) state.overBudgetRuns += 1;
    const candidate =
      result.candidate ??
      candidateFromPacked(arm.id, status, packedItems, result.candidateIds, input);
    const latencyMs = Math.max(0, performance.now() - start);
    const currentRss = rssMb();
    const observation: RunObservation = {
      runId: context.run.runId,
      runIndex: context.run.runIndex,
      arm: arm.id,
      baseId: query.baseId,
      workload: query.workload,
      temperature: query.temperature,
      replicate: query.replicate,
      phase: context.run.phase,
      cacheNamespace: context.run.cacheNamespace,
      cacheMode: context.run.cacheMode,
      cacheHit,
      cacheMapId: mapId,
      latencyMs,
      executeMs,
      buildMs,
      rssMb: currentRss,
      status,
      packedItems,
      candidate,
      measuredInputTokens,
      queryTokens,
      contentTokens,
      truncated: result.truncated ?? contentTokens < packedItems.reduce((t, i) => t + (i.originalTokens ?? i.tokens), 0),
      contentTruncated: result.contentTruncated ?? packedItems.some((item) => item.truncated === true),
      droppedForBudget: result.droppedForBudget ?? 0,
      droppedByK: result.droppedByK ?? 0,
      ...(result.candidateIds !== undefined ? { candidateIds: [...result.candidateIds] } : {}),
      calls: result.calls ?? Math.max(1, recallCalls),
      retries: result.retries ?? 0,
      outputTokens: result.outputTokens ?? 0,
      ...(error !== undefined ? { error } : {}),
    };
    state.observations.push(observation);
    addPhase(state.phases.search, {
      elapsedMs: executeMs,
      inputTokens: measuredInputTokens,
      outputTokens: observation.outputTokens,
      computeMs: executeMs,
      calls: observation.calls,
    });
    if (observation.retries > 0) {
      addPhase(state.phases.retries, {
        elapsedMs: 0,
        computeMs: 0,
        calls: observation.retries,
      });
    }
    const currentRssAfter = currentRss;
    if (currentRssAfter > state.peakRssMb) state.peakRssMb = currentRssAfter;
    if (measuredInputTokens > state.peakContextTokens) {
      state.peakContextTokens = measuredInputTokens;
    }
  });

  // Primary quality observation per distinct base question (warm replicate 0;
  // repetitions are latency-only and never inflate quality n).
  const primaryByArm = new Map<string, Map<string, RunObservation>>();
  const latencyTasksByArm = new Map<string, TaskAttempt[]>();
  for (const [armId, state] of states) {
    const primary = new Map<string, RunObservation>();
    for (const question of questions) {
      const baseId = question.input.id;
      const measured = state.observations.filter(
        (obs) => obs.phase === "measure" && obs.baseId === baseId,
      );
      const chosen =
        measured.find((obs) => obs.temperature === "warm" && obs.replicate === 0) ??
        measured.find((obs) => obs.temperature === "cold" && obs.replicate === 0) ??
        measured[0];
      if (chosen) primary.set(baseId, chosen);
    }
    primaryByArm.set(armId, primary);
    const latencyTasks: TaskAttempt[] = [];
    for (const obs of state.observations) {
      if (obs.phase !== "measure") continue;
      const input = questionsById.get(obs.baseId) as DecisionInput;
      const label = labelsById.get(input.id);
      const primaryObs = primary.get(obs.baseId);
      const primaryScore =
        primaryObs !== undefined
          ? scoreCase(input, label as DecisionLabel, primaryObs.candidate)
          : undefined;
      const outcome =
        obs.status === "timeout"
          ? "timeout"
          : obs.status === "error"
            ? "error"
            : classifyOutcome(label, primaryScore, obs.status);
      latencyTasks.push({
        taskId: `${obs.baseId}#${obs.temperature}-r${obs.replicate}`,
        family: input.family,
        mode: obs.temperature,
        latencyMs: obs.latencyMs,
        outcome,
      });
    }
    latencyTasksByArm.set(armId, latencyTasks);
  }

  const scoresByArm = new Map<string, Map<string, DecisionCaseScore>>();
  for (const [armId, primary] of primaryByArm) {
    const scores = new Map<string, DecisionCaseScore>();
    for (const question of questions) {
      const obs = primary.get(question.input.id);
      if (!obs) continue;
      const label = labelsById.get(question.input.id);
      if (!label) continue;
      scores.set(question.input.id, scoreCase(question.input, label, obs.candidate));
    }
    scoresByArm.set(armId, scores);
  }
  const baselineArmId = states.has("merged5") ? "merged5" : undefined;
  const baselineScores = baselineArmId ? scoresByArm.get(baselineArmId) : undefined;

  const armReports: ArmReport[] = [];
  const entriesByArm: Record<string, ArmReport | undefined> = {};

  for (const armId of armIds) {
    const arm = registry.get(armId) as DecisionCostArm;
    const state = states.get(armId);
    if (!state) {
      const reason = arm.unavailableReason ?? (arm.status ?? "unavailable");
      const report: ArmReport = {
        arm: armId,
        route: arm.route ?? "cpu",
        lever: arm.lever,
        description: arm.description,
        status: "unavailable",
        reason,
        detail:
          armId === "resolution"
            ? "W52 resolution product overridden as unavailable in the active arm registry"
            : "arm unavailable in this environment",
        measured: false,
        measuredRuns: 0,
        warmupRunsExecuted: 0,
        schedule: null,
        quality: null,
        latency: null,
        spanAccounting: null,
        packing: null,
        resources: null,
        phases: null,
        quantities: null,
        accounting: null,
        cost: null,
        costPerCorrectAnswer: null,
      };
      armReports.push(report);
      entriesByArm[armId] = report;
      continue;
    }

    const primary = primaryByArm.get(armId) ?? new Map<string, RunObservation>();
    const scores = scoresByArm.get(armId) ?? new Map<string, DecisionCaseScore>();
    const primaryScores: DecisionCaseScore[] = [];
    const outcomes = {
      supportedCorrect: 0,
      supportedIncorrect: 0,
      abstained: 0,
      timeouts: 0,
      errors: 0,
      attempted: 0,
    };
    const routineOutcomes = { ...outcomes };
    const hardOutcomes = { ...outcomes };
    const taskAttempts: TaskAttempt[] = [];
    for (const question of questions) {
      const input = question.input;
      const label = labelsById.get(input.id);
      const obs = primary.get(input.id);
      if (!label || !obs) continue;
      const score = scores.get(input.id) ?? scoreCase(input, label, obs.candidate);
      primaryScores.push(score);
      const outcome = classifyOutcome(label, score, obs.status);
      outcomes.attempted += 1;
      const bucket = question.workload === "routine" ? routineOutcomes : hardOutcomes;
      bucket.attempted += 1;
      if (outcome === "supported_correct") {
        outcomes.supportedCorrect += 1;
        bucket.supportedCorrect += 1;
      } else if (outcome === "supported_incorrect") {
        outcomes.supportedIncorrect += 1;
        bucket.supportedIncorrect += 1;
      } else if (outcome === "timeout") {
        outcomes.timeouts += 1;
        bucket.timeouts += 1;
      } else if (outcome === "error") {
        outcomes.errors += 1;
        bucket.errors += 1;
      } else {
        outcomes.abstained += 1;
        bucket.abstained += 1;
      }
      taskAttempts.push({
        taskId: input.id,
        family: input.family,
        mode: "warm",
        latencyMs: obs.latencyMs,
        outcome,
      });
    }
    const supportedScores = primaryScores.filter(
      (score) => score.expected.state === "supported",
    );
    const supportedN = supportedScores.length;
    const supportedCorrect = supportedScores.filter((score) => score.correct).length;
    const aggregate: DecisionSupportReport = aggregateDecisionReport(primaryScores, {
      split: "dev",
    });
    const routineQuestions = questions.filter((q) => q.workload === "routine");
    const hardQuestions = questions.filter((q) => q.workload === "hard");
    const breakdown = (list: WorkloadQuestion[], bucket: typeof outcomes) => ({
      n: list.length,
      supportedN: list.filter((q) => labelsById.get(q.input.id)?.state === "supported").length,
      ...bucket,
      successRate:
        bucket.attempted > 0 ? bucket.supportedCorrect / bucket.attempted : undefined,
    });
    const resources: ResourceSnapshot = {
      peakRssMb: state.peakRssMb,
      diskBytes,
      peakContextTokens: state.peakContextTokens,
    };
    const phases: Record<string, PhaseMeasurement> = {};
    for (const [phase, measurement] of Object.entries(state.phases)) {
      phases[phase] = { ...measurement };
    }
    const quantities = sumQuantities(state.phases);
    const accountingInput = {
      ...(rates !== undefined ? { rates } : {}),
      horizonTasks: HORIZON_TASKS,
      phases: state.phases,
      tasks: taskAttempts,
      resources,
    };
    const accounting = summarizeResourceAccounting(accountingInput);
    const latencyTasks = latencyTasksByArm.get(armId) ?? [];
    const latencyAccounting = summarizeResourceAccounting({
      ...(rates !== undefined ? { rates } : {}),
      horizonTasks: HORIZON_TASKS,
      phases: state.phases,
      tasks: latencyTasks,
      resources,
    });

    const measuredObs = state.observations.filter((obs) => obs.phase === "measure");
    const warmObs = measuredObs.filter((obs) => obs.temperature === "warm");
    const coldObs = measuredObs.filter((obs) => obs.temperature === "cold");
    const warmupObs = state.observations.filter((obs) => obs.phase === "warmup");
    const runObservations: DecisionCostRunObservation[] = state.observations.map((obs) => ({
      arm: obs.arm,
      taskId: obs.baseId,
      temperature: obs.temperature,
      ...(obs.temperature === "warm" ? { cacheHit: obs.cacheHit } : {}),
      latencyMs: obs.latencyMs,
      phase: obs.phase,
      workload: obs.workload,
      rssMb: obs.rssMb,
    }));
    const armLatencySplit = splitDecisionCostLatency(runObservations);
    const armTriage = triageDecisionCostRuns(runObservations);
    const scheduleLatency = {
      source: "all measured q55 schedule runs; repetitions latency-only; quality n distinct",
      split: armLatencySplit,
      warm: {
        ...latencyAccounting.latency.warm,
        byWorkload: {
          routine: latencyStats(
            warmObs.filter((o) => o.workload === "routine").map((o) => o.latencyMs),
          ),
          hard: latencyStats(
            warmObs.filter((o) => o.workload === "hard").map((o) => o.latencyMs),
          ),
        },
      },
      cold: {
        ...latencyAccounting.latency.cold,
        byWorkload: {
          routine: latencyStats(
            coldObs.filter((o) => o.workload === "routine").map((o) => o.latencyMs),
          ),
          hard: latencyStats(
            coldObs.filter((o) => o.workload === "hard").map((o) => o.latencyMs),
          ),
        },
      },
      warmup: latencyStats(warmupObs.map((o) => o.latencyMs)),
    };
    const packing = {
      tokenizer: TOKENIZER_ID,
      readerLimit: budget.readerLimit,
      maxTokens: budget.maxTokens,
      k: budget.k,
      maxMeasuredInputTokens: measuredObs.reduce(
        (max, obs) => Math.max(max, obs.measuredInputTokens),
        0,
      ),
      meanMeasuredInputTokens:
        measuredObs.length > 0
          ? measuredObs.reduce((total, obs) => total + obs.measuredInputTokens, 0) /
            measuredObs.length
          : 0,
      maxPackedItems: measuredObs.reduce((max, obs) => Math.max(max, obs.packedItems.length), 0),
      truncatedRuns: measuredObs.filter((obs) => obs.truncated).length,
      contentTruncatedRuns: measuredObs.filter((obs) => obs.contentTruncated).length,
      droppedForBudgetTotal: measuredObs.reduce((total, obs) => total + obs.droppedForBudget, 0),
      droppedByKTotal: measuredObs.reduce((total, obs) => total + obs.droppedByK, 0),
      overBudgetRuns: state.overBudgetRuns,
      questionsWithTruncation: questions.filter((q) => {
        const obs = primary.get(q.input.id);
        return obs?.truncated === true;
      }).length,
    };

    const spanAccounting = buildSpanAccounting(
      questions,
      scores,
      labelsById,
      baselineScores,
      budget,
    );
    const warmCount = warmObs.length;
    const routineWarmCount = warmObs.filter((o) => o.workload === "routine").length;
    const hardWarmCount = warmObs.filter((o) => o.workload === "hard").length;
    const armSchedule = {
      measuredRuns: measuredObs.length,
      warmRuns: warmCount,
      coldRuns: coldObs.length,
      routineWarmRuns: routineWarmCount,
      hardWarmRuns: hardWarmCount,
      routineColdRuns: coldObs.filter((o) => o.workload === "routine").length,
      hardColdRuns: coldObs.filter((o) => o.workload === "hard").length,
      warmupRunsExecuted: warmupObs.length,
      meetsMinimumMeasuredWarmPerArm: warmCount >= MIN_PAIRED_WARM_QUERIES_PER_ARM,
      minimumMeasuredWarmPerArm: MIN_PAIRED_WARM_QUERIES_PER_ARM,
      cache: {
        warmNamespace: state.warmNamespace ?? null,
        warmCacheHits: state.warmHits,
        warmCacheMisses: state.warmMisses,
        coldResets: state.coldResets,
        warmMapCount: state.warmMapIds.size,
        coldMapCount: state.coldMapIds.size,
        cacheIsolated: true,
      },
      coldReset: {
        builds: state.coldResets,
        elapsedMs: state.coldResetMs,
        docTokens: state.coldResetDocTokens,
      },
    };

    const pricing = unitPricingSummary(accounting);
    const report: ArmReport = {
      arm: armId,
      route: arm.route ?? "cpu",
      lever: arm.lever,
      ...(arm.description !== undefined ? { description: arm.description } : {}),
      status: "measured",
      measured: true,
      measuredRuns: measuredObs.length,
      warmupRunsExecuted: warmupObs.length,
      schedule: armSchedule,
      quality: {
        n: questions.length,
        distinctN: questions.length,
        repetitionUnit: FROZEN_WORKLOAD55.evaluation.repetitionUnit,
        repetitionObservationCount: armSchedule.measuredRuns,
        routine: breakdown(routineQuestions, routineOutcomes),
        hard: breakdown(hardQuestions, hardOutcomes),
        outcomes,
        supported: {
          n: supportedN,
          correct: supportedCorrect,
          rate: supportedN > 0 ? supportedCorrect / supportedN : undefined,
          attemptedDenominator: outcomes.attempted,
          rateOverAttempted:
            outcomes.attempted > 0 ? supportedCorrect / outcomes.attempted : undefined,
        },
        retrieval: aggregate.rates.retrieval,
        rates: {
          supported: aggregate.rates.supported,
          pairsBothCorrect: aggregate.rates.pairsBothCorrect,
          defaultControls: aggregate.rates.defaultControls,
          forbiddenAssertions: aggregate.rates.forbiddenAssertions,
          wrongSubjectGrants: aggregate.rates.wrongSubjectGrants,
          integrity: aggregate.rates.integrity,
          correctAbstentions: aggregate.rates.correctAbstentions,
          stateAccuracy: aggregate.rates.stateAccuracy,
        },
        gates: aggregate.gates,
      },
      latency: scheduleLatency,
      latencySplit: armLatencySplit,
      triage: armTriage,
      spanAccounting,
      packing,
      resources,
      phases,
      quantities,
      accounting,
      cost: {
        ...pricing,
        currency: rates?.currency ?? FROZEN_WORKLOAD55.cost.currency,
        priceSource: rates !== undefined ? (rateProvenance ?? "explicit_input") : null,
        rateProvenance: rates !== undefined ? (rateProvenance ?? "explicit_input") : "none",
        priceDisposition: FROZEN_WORKLOAD55.cost.priceDisposition,
        usd: computeDecisionCostUsd(
          {
            inputTokens: quantities.inputTokens,
            outputTokens: quantities.outputTokens,
            computeMs: quantities.computeMs,
          },
          tariffCardFromMeterRates(rates),
        ),
      },
      costPerCorrectAnswer: accounting.costPerCorrectAnswer ?? null,
    };
    armReports.push(report);
    entriesByArm[armId] = report;
  }

  const allRunObservations: DecisionCostRunObservation[] = [];
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalComputeMs = 0;
  for (const state of states.values()) {
    for (const obs of state.observations) {
      allRunObservations.push({
        arm: obs.arm,
        taskId: obs.baseId,
        temperature: obs.temperature,
        ...(obs.temperature === "warm" ? { cacheHit: obs.cacheHit } : {}),
        latencyMs: obs.latencyMs,
        phase: obs.phase,
        workload: obs.workload,
        rssMb: obs.rssMb,
      });
    }
    const armQuantities = sumQuantities(state.phases);
    totalInputTokens += armQuantities.inputTokens;
    totalOutputTokens += armQuantities.outputTokens;
    totalComputeMs += armQuantities.computeMs;
  }
  const latencySplit = splitDecisionCostLatency(allRunObservations);
  const rssTriage = summarizePerArmRss(allRunObservations);
  const triage = triageDecisionCostRuns(allRunObservations);
  const usd = computeDecisionCostUsd(
    {
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      computeMs: totalComputeMs,
    },
    tariffCardFromMeterRates(rates),
  );

  const baselineReport = baselineArmId ? entriesByArm[baselineArmId] : undefined;
  const baselineP95Warm =
    (baselineReport?.latency as { warm?: LatencyStats } | null)?.warm?.p95Ms;
  const baselineP95Cold =
    (baselineReport?.latency as { cold?: LatencyStats } | null)?.cold?.p95Ms;
  const baselineVisible = (baselineReport?.quality as { retrieval?: { visibleSpans?: { numerator?: number } } } | null)
    ?.retrieval?.visibleSpans?.numerator;
  const baselineSupported = (baselineReport?.quality as { supported?: { correct?: number } } | null)
    ?.supported?.correct;
  const comparisons: Record<string, unknown> = {};
  for (const report of armReports) {
    if (report.status === "unavailable") {
      comparisons[report.arm] = {
        status: "unavailable",
        reason: report.reason ?? "unavailable",
        measured: false,
      };
      continue;
    }
    const span = report.spanAccounting as {
      recoveredVsBaseline?: { count?: number };
      displacedVsBaseline?: { count?: number };
      requiredSpans?: { survived?: number };
    } | null;
    const quality = report.quality as {
      supported?: { correct?: number };
      retrieval?: { visibleSpans?: { numerator?: number } };
      outcomes?: { attempted?: number; supportedCorrect?: number };
    } | null;
    const latency = report.latency as { warm?: LatencyStats; cold?: LatencyStats } | null;
    const visible = quality?.retrieval?.visibleSpans?.numerator;
    const supportedCorrect = quality?.supported?.correct;
    const recovered = span?.recoveredVsBaseline?.count ?? 0;
    const displaced = span?.displacedVsBaseline?.count ?? 0;
    const visibleDelta =
      baselineVisible !== undefined && visible !== undefined ? visible - baselineVisible : null;
    const supportedDelta =
      baselineSupported !== undefined && supportedCorrect !== undefined
        ? supportedCorrect - baselineSupported
        : null;
    const warmP95Ratio =
      baselineP95Warm !== undefined &&
      baselineP95Warm > 0 &&
      latency?.warm?.p95Ms !== undefined
        ? latency.warm.p95Ms / baselineP95Warm
        : null;
    const coldP95Ratio =
      baselineP95Cold !== undefined &&
      baselineP95Cold > 0 &&
      latency?.cold?.p95Ms !== undefined
        ? latency.cold.p95Ms / baselineP95Cold
        : null;
    const gains: string[] = [];
    const losses: string[] = [];
    if (report.arm !== "merged5") {
      if (recovered > 0) gains.push(`recovered_required_spans:${recovered}`);
      if (displaced > 0) losses.push(`displaced_required_spans:${displaced}`);
      if (visibleDelta !== null && visibleDelta > 0) gains.push(`visible_covered:+${visibleDelta}`);
      if (visibleDelta !== null && visibleDelta < 0) losses.push(`visible_covered:${visibleDelta}`);
      if (supportedDelta !== null && supportedDelta > 0) gains.push(`supported_correct:+${supportedDelta}`);
      if (supportedDelta !== null && supportedDelta < 0) losses.push(`supported_correct:${supportedDelta}`);
      const baseCost = baselineReport?.costPerCorrectAnswer;
      if (baseCost !== null && baseCost !== undefined && report.costPerCorrectAnswer !== null) {
        if (report.costPerCorrectAnswer < baseCost) gains.push("cost_per_correct_answer_lower");
        if (report.costPerCorrectAnswer > baseCost) losses.push("cost_per_correct_answer_higher");
      }
    }
    comparisons[report.arm] = {
      status: "measured",
      arm: report.arm,
      baselineArm: baselineArmId ?? null,
      recoveredSpans: recovered,
      displacedSpans: displaced,
      requiredSpansSurvived: span?.requiredSpans?.survived ?? null,
      visibleCoveredDelta: visibleDelta,
      supportedCorrectDelta: supportedDelta,
      warmP95MsRatio: warmP95Ratio,
      coldP95MsRatio: coldP95Ratio,
      costPerCorrectAnswer: report.costPerCorrectAnswer,
      gains,
      losses,
      hasGain: gains.length > 0,
      hasLoss: losses.length > 0,
      lossesAsWellAsGainsReported: true,
    };
  }

  const routeReport: Record<string, unknown> = {};
  for (const route of ROUTES) {
    const routeArms = armReports.filter((report) => report.route === route);
    const measured = routeArms.filter((report) => report.status === "measured");
    const unavailable = routeArms.filter((report) => report.status === "unavailable");
    const placeholder =
      route === "dense"
        ? { arm: "dense_search", route: "dense", status: "unavailable", reason: "dense_provider_unavailable_local_cpu" }
        : route === "deep"
          ? { arm: "deep_search", route: "deep", status: "unavailable", reason: "deep_provider_unavailable_local_cpu" }
          : undefined;
    const available = measured.length > 0;
    routeReport[route] = {
      route,
      label: route,
      status: available ? "measured" : "unavailable",
      measured: available,
      ...(available
        ? {}
        : {
            reason:
              route === "dense"
                ? "dense_provider_unavailable_local_cpu"
                : route === "deep"
                  ? "deep_provider_unavailable_local_cpu"
                  : "no_measured_cpu_arm",
          }),
      measuredArms: measured.map((report) => report.arm),
      unavailableArms: [
        ...unavailable.map((report) => ({
          arm: report.arm,
          route: report.route,
          status: "unavailable",
          reason: report.reason ?? "unavailable",
        })),
        ...(placeholder ? [placeholder] : []),
      ],
      arms: [
        ...routeArms.map((report) => ({
          arm: report.arm,
          route: report.route,
          status: report.status,
          ...(report.status === "unavailable" ? { reason: report.reason ?? "unavailable" } : {}),
        })),
        ...(placeholder ? [placeholder] : []),
      ],
    };
  }

  let processPeak = 0;
  for (const state of states.values()) processPeak = Math.max(processPeak, state.peakRssMb);
  for (const report of armReports) {
    if (report.resources) processPeak = Math.max(processPeak, report.resources.peakRssMb);
  }
  const cacheFailures: string[] = [];
  const warmNamespaceOwners = new Map<string, string>();
  const warmMapOwners = new Map<number, string>();
  const coldMapOwners = new Map<number, string>();
  const warmNamespaces = armReports
    .filter((report) => report.status === "measured")
    .map((report) => {
      const state = states.get(report.arm);
      if (!state) return null;
      if (state.warmNamespacesSeen.size !== 1) {
        cacheFailures.push(
          `arm "${report.arm}" observed ${state.warmNamespacesSeen.size} warm cache namespaces`,
        );
      }
      if (state.warmMapIds.size !== 1) {
        cacheFailures.push(
          `arm "${report.arm}" observed ${state.warmMapIds.size} warm cache maps`,
        );
      }
      for (const namespace of state.warmNamespacesSeen) {
        const owner = warmNamespaceOwners.get(namespace);
        if (owner !== undefined && owner !== report.arm) {
          cacheFailures.push(
            `warm namespace "${namespace}" shared by arms "${owner}" and "${report.arm}"`,
          );
        } else {
          warmNamespaceOwners.set(namespace, report.arm);
        }
      }
      for (const mapId of state.warmMapIds) {
        if (warmMapOwners.has(mapId)) {
          cacheFailures.push(`warm cache map ${mapId} shared by arms`);
        } else {
          warmMapOwners.set(mapId, report.arm);
        }
      }
      for (const mapId of state.coldMapIds) {
        if (warmMapOwners.has(mapId)) {
          cacheFailures.push(`arm "${report.arm}" cold cache map ${mapId} is a warm map`);
        }
        if (coldMapOwners.has(mapId)) {
          cacheFailures.push(`cold cache map ${mapId} reused across runs`);
        } else {
          coldMapOwners.set(mapId, report.arm);
        }
      }
      const coldRuns =
        ((report.schedule as { coldRuns?: number } | null)?.coldRuns ?? 0);
      if (state.coldMapIds.size !== state.coldResets) {
        cacheFailures.push(
          `arm "${report.arm}" cold map count ${state.coldMapIds.size} != cold resets ${state.coldResets}`,
        );
      }
      if (state.coldResets !== coldRuns) {
        cacheFailures.push(
          `arm "${report.arm}" cold resets ${state.coldResets} != measured cold runs ${coldRuns}`,
        );
      }
      return state.warmNamespace ?? null;
    });
  // Also verify cross-arm disjointness for cold maps and warm vs cold maps.
  for (const [mapId, owner] of warmMapOwners) {
    const coldOwner = coldMapOwners.get(mapId);
    if (coldOwner !== undefined) {
      cacheFailures.push(`cache map ${mapId} is both warm (${owner}) and cold (${coldOwner})`);
    }
  }
  const cacheIsolation = {
    verified: cacheFailures.length === 0,
    perArmNamespaces: cacheFailures.length === 0,
    coldResetOnEachReplicate: cacheFailures.length === 0,
    failures: cacheFailures,
    warmNamespaces,
    warmMapIdsByArm: Object.fromEntries(
      armReports
        .filter((report) => report.status === "measured")
        .map((report) => [report.arm, [...(states.get(report.arm)?.warmMapIds ?? [])]]),
    ),
    coldRunsReset: armReports
      .filter((report) => report.status === "measured")
      .map((report) => ({
        arm: report.arm,
        coldMapCount: ((report.schedule as { cache?: { coldMapCount?: number } } | null)?.cache
          ?.coldMapCount ?? 0),
        coldResets: ((report.schedule as { cache?: { coldResets?: number } } | null)?.cache
          ?.coldResets ?? 0),
        coldMapsUnique: true,
      })),
  };

  const measuredCold = armReports
    .filter((r) => r.status === "measured")
    .map((r) => ((r.schedule as { coldRuns?: number } | null)?.coldRuns ?? 0));
  const measuredWarm = armReports
    .filter((r) => r.status === "measured")
    .map((r) => ((r.schedule as { warmRuns?: number } | null)?.warmRuns ?? 0));
  const scheduleSummary = {
    schema: Q55_ORDER_SCHEMA,
    fingerprint: schedule.fingerprint,
    seed: schedule.seed,
    arms: schedule.arms,
    replicates: schedule.replicates,
    warmupRunsPerArm: schedule.warmupRunsPerArm,
    queryCount: schedule.queryCount,
    pairCount: schedule.pairCount,
    stratumCounts: schedule.stratumCounts,
    runCount: schedule.runs.length,
    measuredRunsPerArm: {
      map: Object.fromEntries(armReports.filter((r) => r.status === "measured").map((r) => [r.arm, r.measuredRuns])),
      uniqueWarmCounts: [...new Set(measuredWarm)],
      uniqueColdCounts: [...new Set(measuredCold)],
    },
    validation,
  };

  return {
    budget,
    arms: armReports,
    comparisons,
    routes: routeReport,
    processPeakRssMb: processPeak,
    scheduleSummary,
    cacheIsolation,
    latencySplit,
    rssTriage,
    triage,
    usd,
  };
}

// ---------------------------------------------------------------------------
// Synthetic tariff positive control
// ---------------------------------------------------------------------------

export function buildSyntheticTariffPositiveControl(): Record<string, unknown> {
  const phases = emptyPhases();
  phases.initialLoad = {
    elapsedMs: 100,
    inputTokens: 0,
    outputTokens: 0,
    computeMs: 1_000,
    calls: 1,
  };
  phases.indexing = {
    elapsedMs: 500,
    inputTokens: 1_000_000,
    outputTokens: 0,
    computeMs: 2_000,
    calls: 1,
  };
  phases.enrichment = {
    elapsedMs: 200,
    inputTokens: 50_000,
    outputTokens: 10_000,
    computeMs: 500,
    calls: 1,
  };
  phases.search = {
    elapsedMs: 100,
    inputTokens: 20_000,
    outputTokens: 0,
    computeMs: 100,
    calls: 4,
  };
  phases.rerank = {
    elapsedMs: 0,
    inputTokens: 0,
    outputTokens: 0,
    computeMs: 0,
    calls: 0,
  };
  phases.generation = {
    elapsedMs: 100,
    inputTokens: 10_000,
    outputTokens: 5_000,
    computeMs: 100,
    calls: 4,
  };
  phases.retries = {
    elapsedMs: 50,
    inputTokens: 1_000,
    outputTokens: 100,
    computeMs: 50,
    calls: 1,
  };
  phases.maintenance = {
    elapsedMs: 20,
    inputTokens: 0,
    outputTokens: 0,
    computeMs: 20,
    calls: 1,
  };
  const tasks: TaskAttempt[] = [
    { taskId: "pc-1", family: "positive-control", mode: "warm", latencyMs: 10, outcome: "supported_correct" },
    { taskId: "pc-2", family: "positive-control", mode: "warm", latencyMs: 20, outcome: "supported_correct" },
    { taskId: "pc-3", family: "positive-control", mode: "cold", latencyMs: 30, outcome: "supported_correct" },
    { taskId: "pc-4", family: "positive-control", mode: "cold", latencyMs: 40, outcome: "timeout" },
  ];
  const resources: ResourceSnapshot = {
    peakRssMb: 256,
    diskBytes: 1_048_576,
    peakContextTokens: 4_096,
  };
  const report = summarizeResourceAccounting({
    rates: { ...SYNTHETIC_TARIFF_RATES },
    horizonTasks: HORIZON_TASKS,
    phases,
    tasks,
    resources,
  });
  const amortizedSetupCost = report.costs
    ? report.costs.setupCost * (tasks.length / HORIZON_TASKS)
    : undefined;
  const amortizedTotalCost = report.costs
    ? (report.costs.workloadCost ?? 0) + (amortizedSetupCost ?? 0)
    : undefined;
  const expectedCostPerCorrect =
    amortizedTotalCost !== undefined ? amortizedTotalCost / 3 : undefined;
  const matchesFormula =
    report.costPerCorrectAnswer !== undefined &&
    expectedCostPerCorrect !== undefined &&
    Math.abs(report.costPerCorrectAnswer - expectedCostPerCorrect) < 1e-9;
  return {
    label: "synthetic_positive_control_only_not_a_product_result",
    description:
      "Frozen synthetic measurement with explicit tariff rates exercising the full amortized setup formula; not a price claim or product result.",
    rates: { ...SYNTHETIC_TARIFF_RATES },
    horizonTasks: HORIZON_TASKS,
    formula: "(setupCost * attempted / horizonTasks + workloadCost) / supportedCorrect",
    attempted: tasks.length,
    supportedCorrect: 3,
    setupCost: report.costs?.setupCost ?? null,
    workloadCost: report.costs?.workloadCost ?? null,
    amortizedSetupCost: amortizedSetupCost ?? null,
    amortizedTotalCost: amortizedTotalCost ?? null,
    expectedCostPerCorrectAnswer: expectedCostPerCorrect ?? null,
    costPerCorrectAnswer: report.costPerCorrectAnswer ?? null,
    costPerAttempt: report.costPerAttempt ?? null,
    unamortizedCostPerCorrectAnswer: report.unamortizedCostPerCorrectAnswer ?? null,
    matchesFormula,
    complete: report.complete,
    incompleteReasons: report.incompleteReasons,
    report,
  };
}

// ---------------------------------------------------------------------------
// Top-level run
// ---------------------------------------------------------------------------

export interface DecisionCostRunOptions {
  mode?: "local";
  quick?: boolean;
  corpus?: LoadedFixtureCorpus;
  loadCorpus?: () => Promise<LoadedFixtureCorpus>;
  registry?: DecisionCostArmRegistry;
  armOverrides?: readonly DecisionCostArm[];
  backendFactory?: RecallBackendFactory;
  rates?: MeterRates;
  rateProvenance?: string;
  syntheticTariff?: boolean;
  deeperBudget?: number;
  timeoutMs?: number;
  now?: () => Date;
  seed?: number;
  quickRoutinePairs?: number;
  quickHardQuestions?: number;
  routineWarmReplicates?: number;
  hardWarmReplicates?: number;
  routineColdReplicates?: number;
  hardColdReplicates?: number;
  armModule?: string;
  includeScheduleRuns?: boolean;
  validateDigests?: boolean;
}

function resolveRegistry(options: DecisionCostRunOptions): DecisionCostArmRegistry {
  let registry: DecisionCostArmRegistry;
  if (options.registry) {
    registry = options.registry.clone();
  } else {
    registry = createBaselineArmRegistry();
  }
  if (options.armOverrides) {
    for (const arm of options.armOverrides) registry.override(arm);
  }
  for (const id of ARM_IDS) {
    if (!registry.has(id)) {
      const baseline = createBaselineArmRegistry().get(id);
      if (baseline) registry.register(baseline);
    }
  }
  return registry;
}

function fixtureDiskBytes(): number {
  const paths = [
    "evals/decision-support/fixtures/pairs/inputs.ts",
    "evals/decision-support/fixtures/pairs/labels.ts",
    "evals/decision-support/fixtures/edges/inputs.ts",
    "evals/decision-support/fixtures/edges/labels.ts",
  ];
  let total = 0;
  for (const path of paths) {
    try {
      total += statSync(resolve(process.cwd(), path)).size;
    } catch {
      // Non-repository working directory: caller can still inspect loaded bytes.
    }
  }
  return total;
}

function armReportToPlain(report: ArmReport): Record<string, unknown> {
  return { ...report };
}

export async function runDecisionCost(
  options: DecisionCostRunOptions = {},
): Promise<Record<string, unknown>> {
  const registry = resolveRegistry(options);
  if (options.armModule) {
    const modulePath = resolve(process.cwd(), options.armModule);
    const mod = (await import(pathToFileURL(modulePath).href)) as Record<string, unknown>;
    const register =
      (mod.registerDecisionCostArms as ((r: DecisionCostArmRegistry) => unknown) | undefined) ??
      (mod.registerArms as ((r: DecisionCostArmRegistry) => unknown) | undefined);
    if (typeof register === "function") {
      await register(registry);
    } else if (Array.isArray(mod.arms)) {
      for (const arm of mod.arms as DecisionCostArm[]) registry.override(arm);
    } else if (typeof mod.default === "function") {
      await (mod.default as (r: DecisionCostArmRegistry) => unknown)(registry);
    } else {
      throw new Error(
        "arm module must export registerDecisionCostArms(registry), registerArms(registry), arms[], or default(registry)",
      );
    }
  }
  const corpus = options.corpus ?? (await (options.loadCorpus ?? loadDefaultFixtureCorpus)());
  if (corpus.issues.length > 0) {
    throw new Error(
      `decision-support corpus invalid: ${corpus.issues
        .slice(0, 12)
        .map((issue) => `${issue.path}: ${issue.message}`)
        .join("; ")}`,
    );
  }
  const inputsDigest = sha256Hex(canonicalJson(corpus.inputs));
  const labelsDigest = sha256Hex(canonicalJson(corpus.labels));
  const digestsMatchFrozen =
    inputsDigest === FROZEN_WORKLOAD55.inputsDigest &&
    labelsDigest === FROZEN_WORKLOAD55.labelsDigest;
  if (options.validateDigests !== false && !digestsMatchFrozen) {
    throw new Error("decision-support corpus digests do not match frozen W50 workload");
  }
  const selection = selectWorkload(corpus, {
    quick: options.quick,
    quickRoutinePairs: options.quickRoutinePairs,
    quickHardQuestions: options.quickHardQuestions,
  });
  const questionsById = new Map(selection.questions.map((q) => [q.input.id, q.input]));
  const labelsById = new Map(corpus.labels.map((label) => [label.id, label]));
  for (const question of selection.questions) {
    if (!labelsById.has(question.input.id)) {
      throw new Error(`missing label for ${question.input.id}`);
    }
  }
  const arms = registry.ids();
  const scheduleArms = arms.filter((id) => (ARM_IDS as readonly string[]).includes(id));
  const { schedule, queries } = buildDecisionCostSchedule(selection.questions, {
    arms: scheduleArms,
    seed: options.seed ?? FROZEN_WORKLOAD55.timing.seed,
    warmupsPerArm: FROZEN_WORKLOAD55.timing.warmupsPerArm,
    routineWarmReplicates: options.routineWarmReplicates,
    hardWarmReplicates: options.hardWarmReplicates,
    routineColdReplicates: options.routineColdReplicates,
    hardColdReplicates: options.hardColdReplicates,
  });
  const budget: ArmQueryBudget = {
    k: FROZEN_WORKLOAD55.evaluation.k,
    maxTokens: FROZEN_WORKLOAD55.evaluation.maxTokens,
    readerLimit: FROZEN_WORKLOAD55.evaluation.readerLimit,
  };
  const backendFactory = options.backendFactory ?? createCortexRecallBackend;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const diskBytes = fixtureDiskBytes();
  const rates = options.syntheticTariff
    ? { ...SYNTHETIC_TARIFF_RATES }
    : options.rates;
  const rateProvenance = options.syntheticTariff
    ? "synthetic_positive_control_rates"
    : options.rates
      ? (options.rateProvenance ?? "cli_explicit")
      : "none";

  const evaluation = await evaluateBudget({
    questions: selection.questions,
    questionsById,
    labelsById,
    schedule,
    queries,
    registry,
    backendFactory,
    budget,
    timeoutMs,
    ...(rates !== undefined ? { rates } : {}),
    rateProvenance,
    diskBytes,
  });

  let deeperReport: Record<string, unknown>;
  if (options.deeperBudget !== undefined) {
    const deeperBudgetValue = options.deeperBudget;
    if (!Number.isInteger(deeperBudgetValue) || deeperBudgetValue < 1) {
      throw new Error("deeperBudget must be a positive integer");
    }
    const deeperBudget: ArmQueryBudget = {
      k: FROZEN_WORKLOAD55.evaluation.k,
      maxTokens: deeperBudgetValue,
      readerLimit: deeperBudgetValue,
    };
    const deeper = await evaluateBudget({
      questions: selection.questions,
      questionsById,
      labelsById,
      schedule,
      queries,
      registry,
      backendFactory,
      budget: deeperBudget,
      timeoutMs,
      ...(rates !== undefined ? { rates } : {}),
      rateProvenance,
      diskBytes,
    });
    deeperReport = {
      requested: true,
      status: "measured",
      separated: true,
      budget: deeperBudgetValue,
      budgetConfig: deeperBudget,
      mainBudgetConfig: budget,
      scheduleFingerprint: schedule.fingerprint,
      arms: deeper.arms.map(armReportToPlain),
      comparisons: deeper.comparisons,
      routes: deeper.routes,
      processPeakRssMb: deeper.processPeakRssMb,
      cacheIsolation: deeper.cacheIsolation,
      latencySplit: deeper.latencySplit,
      rssTriage: deeper.rssTriage,
      triage: deeper.triage,
      usd: deeper.usd,
    };
  } else {
    deeperReport = {
      requested: false,
      status: "not_run",
      separated: true,
      budget: null,
      budgetConfig: null,
      reason: "Pass --deeper-budget <n> to run a separate deeper-budget comparison.",
    };
  }

  const selectionCounts = {
    mode: selection.quick ? "quick" : "full",
    distinctQuestions: selection.questions.length,
    routineQuestions: selection.routine.length,
    hardQuestions: selection.hard.length,
    routinePairs: selection.routinePairs,
    hardQuestionsSelected: selection.hardQuestions,
    routineWarmReplicates: options.routineWarmReplicates ?? FROZEN_WORKLOAD55.routine.warmReplicates,
    hardWarmReplicates: options.hardWarmReplicates ?? FROZEN_WORKLOAD55.hard.warmReplicates,
    routineColdReplicates: options.routineColdReplicates ?? FROZEN_WORKLOAD55.routine.coldReplicates,
    hardColdReplicates: options.hardColdReplicates ?? FROZEN_WORKLOAD55.hard.coldReplicates,
  };
  const warmCountsByArm = evaluation.arms
    .filter((arm) => arm.status === "measured")
    .map((arm) => {
      const sched = arm.schedule as {
        warmRuns?: number;
        routineWarmRuns?: number;
        hardWarmRuns?: number;
        coldRuns?: number;
      } | null;
      return {
        arm: arm.arm,
        warmRuns: sched?.warmRuns ?? 0,
        routineWarmRuns: sched?.routineWarmRuns ?? 0,
        hardWarmRuns: sched?.hardWarmRuns ?? 0,
        coldRuns: sched?.coldRuns ?? 0,
      };
    });

  const report: Record<string, unknown> = {
    schema: DECISION_COST_SCHEMA,
    generatedAt: (options.now?.() ?? new Date()).toISOString(),
    mode: options.mode ?? "local",
    offline: true,
    quick: selection.quick === true,
    workload: {
      schema: FROZEN_WORKLOAD55.schema,
      frozen: FROZEN_WORKLOAD55,
      scope: FROZEN_WORKLOAD55.scope,
      selection: selectionCounts,
      routine: { set: "pairs", members: selection.routine.length },
      hard: { set: "edges", questions: selection.hard.length },
      digests: {
        inputs: inputsDigest,
        labels: labelsDigest,
        expectedInputs: FROZEN_WORKLOAD55.inputsDigest,
        expectedLabels: FROZEN_WORKLOAD55.labelsDigest,
        matchFrozen: digestsMatchFrozen,
      },
      separation: {
        routinePairMembers: selection.routine.length,
        hardEdgeQuestions: selection.hard.length,
        retrievalReceivesLabels: false,
        retrievalReceivesEvaluatorIds: false,
        retrievalReceivesCategories: false,
        labelFreeInputs: true,
      },
    },
    budget: {
      k: budget.k,
      maxTokens: budget.maxTokens,
      readerLimit: budget.readerLimit,
      tokenizer: TOKENIZER_ID,
      deeperBudgetSeparate: true,
    },
    schedule: {
      ...evaluation.scheduleSummary,
      warmupsPerArm: FROZEN_WORKLOAD55.timing.warmupsPerArm,
      warmCountsByArm,
      cacheIsolation: evaluation.cacheIsolation,
      ...(options.includeScheduleRuns ? { runs: schedule.runs } : {}),
    },
    routes: evaluation.routes,
    arms: evaluation.arms.map(armReportToPlain),
    comparisons: {
      baselineArm: "merged5",
      lossesAsWellAsGainsReported: true,
      arms: evaluation.comparisons,
    },
    accountingBasis: {
      p55Tasks: "one primary warm-replicate task per distinct question; quality n = distinct questions; timeouts/errors stay in attempted",
      setupPhases: "one complete workload ingest per arm: first warm cache build per distinct question (initialLoad + indexing + enrichment)",
      workloadPhases: "all executed q55 schedule runs (warmups + measured warm + measured cold); cold reset rebuilds charged to workload maintenance",
      latency: "all measured warm/cold q55 schedule runs split separately; repetition runs are latency-only and never inflate quality n",
      horizonTasks: HORIZON_TASKS,
    },
    pricing: {
      priceSource: null,
      currency: rates?.currency ?? FROZEN_WORKLOAD55.cost.currency,
      horizonTasks: HORIZON_TASKS,
      frozenBeforeComparison: true,
      amortization: FROZEN_WORKLOAD55.cost.amortization,
      explicitRates: rates ?? null,
      ratesProvided: rates !== undefined,
      rateProvenance,
      priceDisposition: FROZEN_WORKLOAD55.cost.priceDisposition,
      usd: evaluation.usd,
      formulas: {
        amortizedSetupCost: "setupCost * attempted / horizonTasks",
        amortizedTotalCost: "workloadCost + setupCost * attempted / horizonTasks",
        costPerAttempt: "(workloadCost + setupCost * attempted / horizonTasks) / attempted",
        costPerCorrectAnswer:
          "(workloadCost + setupCost * attempted / horizonTasks) / supportedCorrect",
        unamortizedCostPerCorrectAnswer: "(setupCost + workloadCost) / supportedCorrect",
        zeroOrIncomplete: "costPerCorrectAnswer is undefined/null, never 0",
      },
      noFabricatedZero: true,
      quantitiesSeparateFromPrices: true,
    },
    positiveControls: {
      syntheticTariff: buildSyntheticTariffPositiveControl(),
    },
    deeperBudget: deeperReport,
    latencySplit: evaluation.latencySplit,
    rssTriage: evaluation.rssTriage,
    triage: evaluation.triage,
    usd: evaluation.usd,
    resources: {
      processPeakRssMb: evaluation.processPeakRssMb,
      diskBytes,
      diskDefinition: "frozen decision-support fixture source bytes on disk; engine storage is in-memory",
      contextDefinition: "max measured packed input tokens per arm (query + packed passages)",
      separatePerArm: true,
      rssTriage: evaluation.rssTriage,
    },
    armModules: options.armModule ? [options.armModule] : [],
    limits: [
      "Development-only frozen W50 authored corpus; no sealed, external, live model or participant evidence.",
      "Local W50 ordinary recall baseline has no resolution state, so baseline supported_correct is 0 and costPerCorrectAnswer is undefined/null even when tariff rates are supplied.",
      "Dense and deep provider routes are unavailable on local CPU and remain explicitly unavailable.",
      "The resolution arm runs the real W52 CortexEngine.recall({ resolution }) product on local CPU; an explicit unavailable registry override remains distinguishable." ,
      "Repetition schedule runs measure latency only and never inflate quality n.",
      "No price assumption is made; quantities are reported separately from prices.",
    ],
  };
  return report;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export interface DecisionCostCliOptions {
  local: boolean;
  json: boolean;
  out?: string;
  deeperBudget?: number;
  quick: boolean;
  rates?: MeterRates;
  syntheticTariff: boolean;
  timeoutMs: number;
  armModule?: string;
  help: boolean;
}

export const DECISION_COST_USAGE = `Usage: bun --no-env-file run evals/ops-scale-bench/src/decision-cost.ts [options]

Runs the Wave 55 §7 bounded retrieval ablations on the frozen W50 development
workload. Offline local CPU only; emits JSON to stdout; writes a file only when
--out is passed.

  --local                    Local CPU matrix (default)
  --json                     Machine-readable JSON on stdout
  --out <path>               Also write the JSON report to <path>
  --deeper-budget <n>        Run a separate deeper reader budget comparison
  --quick                    Small deterministic slice for unit tests
  --synthetic-tariff         Apply frozen synthetic tariff rates (positive control)
  --tariff-input <n>         Explicit price per million input tokens
  --tariff-output <n>        Explicit price per million output tokens
  --tariff-compute <n>       Explicit price per compute second
  --currency <code>          Currency for explicit tariffs (default USD)
  --timeout-ms <n>           Per-run arm timeout in milliseconds (default 10000)
  --arm-module <path>        Module exporting arms or registerArms(registry)
  --help                     Show this help`;

export function parseDecisionCostCliArgs(argv: readonly string[]): DecisionCostCliOptions {
  const options: DecisionCostCliOptions = {
    local: true,
    json: false,
    quick: false,
    syntheticTariff: false,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    help: false,
  };
  let tariffInput: number | undefined;
  let tariffOutput: number | undefined;
  let tariffCompute: number | undefined;
  let currency = "USD";
  const readNumber = (flag: string, raw: string | undefined): number => {
    if (raw === undefined) throw new Error(`${flag} requires a number`);
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) {
      throw new Error(`${flag} must be a non-negative finite number`);
    }
    return value;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--local") {
      options.local = true;
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg === "--quick") {
      options.quick = true;
    } else if (arg === "--synthetic-tariff") {
      options.syntheticTariff = true;
    } else if (arg === "--out") {
      const value = argv[index + 1];
      index += 1;
      if (!value) throw new Error("--out requires a path");
      options.out = value;
    } else if (arg === "--deeper-budget") {
      const raw = argv[index + 1];
      index += 1;
      const value = readNumber("--deeper-budget", raw);
      if (!Number.isInteger(value) || value < 1) {
        throw new Error("--deeper-budget must be a positive integer");
      }
      options.deeperBudget = value;
    } else if (arg === "--tariff-input") {
      tariffInput = readNumber("--tariff-input", argv[index + 1]);
      index += 1;
    } else if (arg === "--tariff-output") {
      tariffOutput = readNumber("--tariff-output", argv[index + 1]);
      index += 1;
    } else if (arg === "--tariff-compute") {
      tariffCompute = readNumber("--tariff-compute", argv[index + 1]);
      index += 1;
    } else if (arg === "--currency") {
      const value = argv[index + 1];
      index += 1;
      if (!value) throw new Error("--currency requires a value");
      currency = value;
    } else if (arg === "--timeout-ms") {
      const raw = argv[index + 1];
      index += 1;
      const value = readNumber("--timeout-ms", raw);
      if (!Number.isInteger(value) || value < 1) {
        throw new Error("--timeout-ms must be a positive integer");
      }
      options.timeoutMs = value;
    } else if (arg === "--arm-module") {
      const value = argv[index + 1];
      index += 1;
      if (!value) throw new Error("--arm-module requires a path");
      options.armModule = value;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  const tariffParts = [tariffInput, tariffOutput, tariffCompute].filter(
    (value) => value !== undefined,
  ).length;
  if (tariffParts > 0 && tariffParts < 3) {
    throw new Error(
      "--tariff-input, --tariff-output and --tariff-compute must all be supplied together",
    );
  }
  if (tariffParts === 3) {
    options.rates = {
      currency,
      inputPerMillionTokens: tariffInput as number,
      outputPerMillionTokens: tariffOutput as number,
      computePerSecond: tariffCompute as number,
    };
  }
  return options;
}

export async function runDecisionCostCli(
  argv: readonly string[],
  dependencies: {
    run?: (options: DecisionCostRunOptions) => Promise<Record<string, unknown>>;
    now?: () => Date;
  } = {},
): Promise<{ exitCode: number; payload: Record<string, unknown> }> {
  let options: DecisionCostCliOptions;
  try {
    options = parseDecisionCostCliArgs(argv);
  } catch (error) {
    return {
      exitCode: 2,
      payload: { status: "error", error: error instanceof Error ? error.message : String(error) },
    };
  }
  if (options.help) return { exitCode: 0, payload: { usage: DECISION_COST_USAGE } };
  try {
    const run = dependencies.run ?? runDecisionCost;
    const payload = await run({
      mode: "local",
      quick: options.quick,
      ...(options.rates !== undefined ? { rates: options.rates } : {}),
      ...(options.syntheticTariff ? { syntheticTariff: true } : {}),
      ...(options.deeperBudget !== undefined ? { deeperBudget: options.deeperBudget } : {}),
      timeoutMs: options.timeoutMs,
      ...(options.armModule ? { armModule: options.armModule } : {}),
      ...(dependencies.now ? { now: dependencies.now } : {}),
    });
    const report = { ...payload, cli: { local: options.local, json: options.json, quick: options.quick, out: options.out ?? null } };
    if (options.out !== undefined) {
      const outPath = resolve(process.cwd(), options.out);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    }
    return { exitCode: 0, payload: report };
  } catch (error) {
    return {
      exitCode: 2,
      payload: { status: "error", error: error instanceof Error ? error.message : String(error) },
    };
  }
}

async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const result = await runDecisionCostCli(argv);
  const body = argv.includes("--json")
    ? JSON.stringify(result.payload)
    : JSON.stringify(result.payload, null, 2);
  process.stdout.write(`${body}\n`);
  return result.exitCode;
}

if (import.meta.main) {
  const code = await main();
  process.exit(code);
}
