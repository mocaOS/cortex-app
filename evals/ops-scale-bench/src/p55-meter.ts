/**
 * Wave 55 (§7.4) — resource accounting for latency, usage, retries, indexing
 * amortization and cost per correct answer (`cortex/resource-accounting@1`).
 *
 * The helper is pure and deterministic: callers supply measured quantities
 * (elapsed milliseconds, token/compute usage, task outcomes, rates, resources
 * and a fixed amortization horizon). No clock, I/O, provider or network is read.
 *
 * Accounting rules:
 *  - Every phase (`initialLoad`, `indexing`, `enrichment`, `search`, `rerank`,
 *    `generation`, `retries`, `maintenance`) must be present with measured
 *    non-negative numbers. Zero is a valid measurement; a missing value is
 *    incomplete accounting, not zero.
 *  - `calls` on the `retries` phase is the retry count. Retry latency, tokens and
 *    compute are reported in the `retries` phase and included in workload cost.
 *  - Task outcomes include timeouts and errors in `attempted`; a timeout is
 *    never dropped from the attempted-task denominator.
 *  - Cold and warm latency distributions are reported separately.
 *  - Token/compute quantities (`usage`) are reported separately from prices
 *    (`rates`) and monetary totals (`costs`).
 *  - Setup phases (`initialLoad`, `indexing`, `enrichment`) are amortized over
 *    the fixed `horizonTasks`: for a workload of `N` attempted tasks and `C`
 *    supported correct answers, amortized setup for the workload is
 *    `setupCost * N / horizonTasks`, so:
 *      costPerAttempt = (workloadCost + amortizedSetupCost) / N
 *      costPerCorrectAnswer = (workloadCost + amortizedSetupCost) / C
 *    `unamortizedCostPerCorrectAnswer` is `(setupCost + workloadCost) / C`.
 *  - Zero supported correct answers or any incomplete accounting yields
 *    `costPerCorrectAnswer: undefined` (never `0` / a free result).
 */

export const RESOURCE_ACCOUNTING_SCHEMA = "cortex/resource-accounting@1" as const;

export const RESOURCE_PHASES = [
  "initialLoad",
  "indexing",
  "enrichment",
  "search",
  "rerank",
  "generation",
  "retries",
  "maintenance",
] as const;

export type ResourcePhase = (typeof RESOURCE_PHASES)[number];

export const SETUP_PHASES: readonly ResourcePhase[] = [
  "initialLoad",
  "indexing",
  "enrichment",
];

export const WORKLOAD_PHASES: readonly ResourcePhase[] = [
  "search",
  "rerank",
  "generation",
  "retries",
  "maintenance",
];

export const TASK_OUTCOMES = [
  "supported_correct",
  "supported_incorrect",
  "abstained",
  "timeout",
  "error",
] as const;

export type TaskOutcome = (typeof TASK_OUTCOMES)[number];
export type TaskMode = "cold" | "warm";

/** Fixed unit prices, kept separate from measured usage quantities. */
export interface MeterRates {
  currency: string;
  /** Price per one million input tokens. */
  inputPerMillionTokens: number;
  /** Price per one million output tokens. */
  outputPerMillionTokens: number;
  /** Price per compute second. */
  computePerSecond: number;
}

/** Measured usage for one phase. All fields are required; 0 is measured zero. */
export interface PhaseMeasurement {
  elapsedMs: number;
  inputTokens: number;
  outputTokens: number;
  computeMs: number;
  calls: number;
}

/** One attempted task; timeouts and errors remain in the attempted set. */
export interface TaskAttempt {
  taskId: string;
  family: string;
  mode: TaskMode;
  latencyMs: number;
  outcome: TaskOutcome;
}

export interface ResourceSnapshot {
  peakRssMb: number;
  diskBytes: number;
  peakContextTokens: number;
}

export interface ResourceAccountingInput {
  rates?: MeterRates;
  horizonTasks?: number;
  phases?: Partial<Record<ResourcePhase, PhaseMeasurement>>;
  tasks?: readonly TaskAttempt[];
  resources?: ResourceSnapshot;
}

export interface LatencyStats {
  count: number;
  minMs?: number;
  medianMs?: number;
  p95Ms?: number;
  maxMs?: number;
  meanMs?: number;
}

export interface AttemptSummary {
  /** All attempted tasks, including timeouts and errors. */
  attempted: number;
  supportedCorrect: number;
  supportedIncorrect: number;
  abstained: number;
  timeouts: number;
  errors: number;
  /** supportedCorrect / attempted; undefined when no task was attempted. */
  successRate: number | undefined;
  /** timeouts / attempted; undefined when no task was attempted. */
  timeoutRate: number | undefined;
}

export interface AttemptReport extends AttemptSummary {
  byMode: Record<TaskMode, AttemptSummary>;
}

export interface PhaseSummary {
  phase: ResourcePhase;
  kind: "setup" | "workload";
  calls: number;
  elapsedMs: number;
  usage: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    computeMs: number;
  };
}

export interface UsageSummary {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  computeMs: number;
  computeSeconds: number;
  /** Number of retry calls, from `phases.retries.calls`. */
  retries: number;
}

export interface PhaseCost {
  inputTokenCost: number;
  outputTokenCost: number;
  computeCost: number;
  totalCost: number;
}

export interface CostBreakdown {
  currency: string;
  inputTokenCost: number;
  outputTokenCost: number;
  computeCost: number;
  totalCost: number;
  setupCost: number;
  workloadCost: number;
  byPhase: Record<ResourcePhase, PhaseCost>;
}

export interface AmortizationSummary {
  horizonTasks: number;
  setupCost: number;
  setupCostPerTask: number;
  workloadAttempts: number;
  amortizedSetupCost: number;
  amortizedTotalCost: number;
}

export interface ResourceAccountingReport {
  schema: typeof RESOURCE_ACCOUNTING_SCHEMA;
  complete: boolean;
  incompleteReasons: string[];
  latency: {
    cold: LatencyStats;
    warm: LatencyStats;
    all: LatencyStats;
  };
  attempts: AttemptReport;
  phases: Partial<Record<ResourcePhase, PhaseSummary>>;
  usage?: UsageSummary;
  resources?: ResourceSnapshot;
  rates?: MeterRates;
  horizonTasks?: number;
  costs?: CostBreakdown;
  amortization?: AmortizationSummary;
  costPerAttempt: number | undefined;
  costPerCorrectAnswer: number | undefined;
  unamortizedCostPerCorrectAnswer: number | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validateRates(raw: unknown, reasons: string[]): MeterRates | undefined {
  if (raw === undefined) {
    reasons.push("missing_rates");
    return undefined;
  }
  if (!isRecord(raw)) {
    reasons.push("invalid_rates");
    return undefined;
  }
  const currency = raw.currency;
  const input = raw.inputPerMillionTokens;
  const output = raw.outputPerMillionTokens;
  const compute = raw.computePerSecond;
  if (!isNonEmptyString(currency)) {
    reasons.push("invalid_rate:currency");
    return undefined;
  }
  if (!isFiniteNonNegative(input)) {
    reasons.push("invalid_rate:inputPerMillionTokens");
    return undefined;
  }
  if (!isFiniteNonNegative(output)) {
    reasons.push("invalid_rate:outputPerMillionTokens");
    return undefined;
  }
  if (!isFiniteNonNegative(compute)) {
    reasons.push("invalid_rate:computePerSecond");
    return undefined;
  }
  return {
    currency,
    inputPerMillionTokens: input,
    outputPerMillionTokens: output,
    computePerSecond: compute,
  };
}

function validateHorizon(raw: unknown, reasons: string[]): number | undefined {
  if (raw === undefined) {
    reasons.push("missing_horizon");
    return undefined;
  }
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
    reasons.push("invalid_horizon");
    return undefined;
  }
  return raw;
}

function validatePhaseMeasurement(
  raw: unknown,
  phase: ResourcePhase,
  reasons: string[],
): PhaseMeasurement | undefined {
  if (raw === undefined) {
    reasons.push(`missing_phase:${phase}`);
    return undefined;
  }
  if (!isRecord(raw)) {
    reasons.push(`invalid_phase:${phase}`);
    return undefined;
  }
  const elapsedMs = raw.elapsedMs;
  const inputTokens = raw.inputTokens;
  const outputTokens = raw.outputTokens;
  const computeMs = raw.computeMs;
  const calls = raw.calls;
  if (!isFiniteNonNegative(elapsedMs)) {
    reasons.push(`invalid_phase:${phase}:elapsedMs`);
    return undefined;
  }
  if (!isFiniteNonNegative(inputTokens)) {
    reasons.push(`invalid_phase:${phase}:inputTokens`);
    return undefined;
  }
  if (!isFiniteNonNegative(outputTokens)) {
    reasons.push(`invalid_phase:${phase}:outputTokens`);
    return undefined;
  }
  if (!isFiniteNonNegative(computeMs)) {
    reasons.push(`invalid_phase:${phase}:computeMs`);
    return undefined;
  }
  if (!isFiniteNonNegative(calls) || !Number.isInteger(calls)) {
    reasons.push(`invalid_phase:${phase}:calls`);
    return undefined;
  }
  return { elapsedMs, inputTokens, outputTokens, computeMs, calls };
}

function validatePhase(
  raw: unknown,
  phase: ResourcePhase,
  reasons: string[],
): PhaseSummary | undefined {
  const measurement = validatePhaseMeasurement(raw, phase, reasons);
  if (measurement === undefined) return undefined;
  return {
    phase,
    kind: SETUP_PHASES.includes(phase) ? "setup" : "workload",
    calls: measurement.calls,
    elapsedMs: measurement.elapsedMs,
    usage: {
      inputTokens: measurement.inputTokens,
      outputTokens: measurement.outputTokens,
      totalTokens: measurement.inputTokens + measurement.outputTokens,
      computeMs: measurement.computeMs,
    },
  };
}

function validateTask(raw: unknown): TaskAttempt | undefined {
  if (!isRecord(raw)) return undefined;
  const taskId = raw.taskId;
  const family = raw.family;
  const mode = raw.mode;
  const latencyMs = raw.latencyMs;
  const outcome = raw.outcome;
  if (!isNonEmptyString(taskId) || !isNonEmptyString(family)) return undefined;
  if (mode !== "cold" && mode !== "warm") return undefined;
  if (!isFiniteNonNegative(latencyMs)) return undefined;
  if (typeof outcome !== "string" || !TASK_OUTCOMES.includes(outcome as TaskOutcome)) {
    return undefined;
  }
  return {
    taskId,
    family,
    mode,
    latencyMs,
    outcome: outcome as TaskOutcome,
  };
}

function validateTasks(raw: unknown, reasons: string[]): TaskAttempt[] {
  if (raw === undefined) {
    reasons.push("missing_tasks");
    return [];
  }
  if (!Array.isArray(raw)) {
    reasons.push("invalid_tasks");
    return [];
  }
  const tasks: TaskAttempt[] = [];
  raw.forEach((item, index) => {
    const task = validateTask(item);
    if (task === undefined) {
      reasons.push(`invalid_task:${index}`);
      return;
    }
    tasks.push(task);
  });
  return tasks;
}

function validateResources(raw: unknown, reasons: string[]): ResourceSnapshot | undefined {
  if (raw === undefined) {
    reasons.push("missing_resources");
    return undefined;
  }
  if (!isRecord(raw)) {
    reasons.push("invalid_resources");
    return undefined;
  }
  const peakRssMb = raw.peakRssMb;
  const diskBytes = raw.diskBytes;
  const peakContextTokens = raw.peakContextTokens;
  if (!isFiniteNonNegative(peakRssMb)) {
    reasons.push("invalid_resources:peakRssMb");
    return undefined;
  }
  if (!isFiniteNonNegative(diskBytes)) {
    reasons.push("invalid_resources:diskBytes");
    return undefined;
  }
  if (!isFiniteNonNegative(peakContextTokens)) {
    reasons.push("invalid_resources:peakContextTokens");
    return undefined;
  }
  return { peakRssMb, diskBytes, peakContextTokens };
}

function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 1) return sorted[0]!;
  const rank = (sorted.length - 1) * fraction;
  const lower = Math.floor(rank);
  const upper = Math.ceil(rank);
  const lowValue = sorted[lower]!;
  const highValue = sorted[upper]!;
  if (lower === upper) return lowValue;
  return lowValue + (highValue - lowValue) * (rank - lower);
}

function latencyStats(samples: readonly number[]): LatencyStats {
  const count = samples.length;
  if (count === 0) return { count: 0 };
  const sorted = [...samples].sort((left, right) => left - right);
  const sum = sorted.reduce((total, value) => total + value, 0);
  return {
    count,
    minMs: sorted[0]!,
    medianMs: percentile(sorted, 0.5),
    p95Ms: percentile(sorted, 0.95),
    maxMs: sorted[count - 1]!,
    meanMs: sum / count,
  };
}

function summarizeAttempts(tasks: readonly TaskAttempt[]): AttemptSummary {
  let supportedCorrect = 0;
  let supportedIncorrect = 0;
  let abstained = 0;
  let timeouts = 0;
  let errors = 0;
  for (const task of tasks) {
    switch (task.outcome) {
      case "supported_correct":
        supportedCorrect += 1;
        break;
      case "supported_incorrect":
        supportedIncorrect += 1;
        break;
      case "abstained":
        abstained += 1;
        break;
      case "timeout":
        timeouts += 1;
        break;
      case "error":
        errors += 1;
        break;
    }
  }
  const attempted = tasks.length;
  return {
    attempted,
    supportedCorrect,
    supportedIncorrect,
    abstained,
    timeouts,
    errors,
    successRate: attempted > 0 ? supportedCorrect / attempted : undefined,
    timeoutRate: attempted > 0 ? timeouts / attempted : undefined,
  };
}

function priceUsage(
  usage: { inputTokens: number; outputTokens: number; computeMs: number },
  rates: MeterRates,
): PhaseCost {
  const inputTokenCost =
    (usage.inputTokens / 1_000_000) * rates.inputPerMillionTokens;
  const outputTokenCost =
    (usage.outputTokens / 1_000_000) * rates.outputPerMillionTokens;
  const computeCost = (usage.computeMs / 1000) * rates.computePerSecond;
  return {
    inputTokenCost,
    outputTokenCost,
    computeCost,
    totalCost: inputTokenCost + outputTokenCost + computeCost,
  };
}

function buildUsage(phases: Partial<Record<ResourcePhase, PhaseSummary>>): UsageSummary {
  let inputTokens = 0;
  let outputTokens = 0;
  let computeMs = 0;
  for (const phase of RESOURCE_PHASES) {
    const summary = phases[phase]!;
    inputTokens += summary.usage.inputTokens;
    outputTokens += summary.usage.outputTokens;
    computeMs += summary.usage.computeMs;
  }
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    computeMs,
    computeSeconds: computeMs / 1000,
    retries: phases.retries!.calls,
  };
}

function buildCosts(
  phases: Partial<Record<ResourcePhase, PhaseSummary>>,
  rates: MeterRates,
): CostBreakdown {
  const byPhase = {} as Record<ResourcePhase, PhaseCost>;
  let inputTokenCost = 0;
  let outputTokenCost = 0;
  let computeCost = 0;
  let setupCost = 0;
  let workloadCost = 0;
  for (const phase of RESOURCE_PHASES) {
    const summary = phases[phase]!;
    const cost = priceUsage(summary.usage, rates);
    byPhase[phase] = cost;
    inputTokenCost += cost.inputTokenCost;
    outputTokenCost += cost.outputTokenCost;
    computeCost += cost.computeCost;
    if (summary.kind === "setup") setupCost += cost.totalCost;
    else workloadCost += cost.totalCost;
  }
  return {
    currency: rates.currency,
    inputTokenCost,
    outputTokenCost,
    computeCost,
    totalCost: setupCost + workloadCost,
    setupCost,
    workloadCost,
    byPhase,
  };
}

/**
 * Summarizes a measured resource snapshot. Missing or invalid measurements make
 * the report `complete: false` and leave all cost-per-answer metrics undefined.
 */
export function summarizeResourceAccounting(
  input: ResourceAccountingInput,
): ResourceAccountingReport {
  const source = (isRecord(input) ? input : {}) as ResourceAccountingInput;
  const reasons: string[] = [];

  const rates = validateRates(source.rates, reasons);
  const horizonTasks = validateHorizon(source.horizonTasks, reasons);
  const resources = validateResources(source.resources, reasons);

  const phases: Partial<Record<ResourcePhase, PhaseSummary>> = {};
  if (source.phases === undefined) {
    reasons.push("missing_phases");
  } else if (!isRecord(source.phases)) {
    reasons.push("invalid_phases");
  } else {
    for (const phase of RESOURCE_PHASES) {
      const summary = validatePhase(source.phases[phase], phase, reasons);
      if (summary !== undefined) phases[phase] = summary;
    }
  }

  const tasks = validateTasks(source.tasks, reasons);

  const coldTasks = tasks.filter((task) => task.mode === "cold");
  const warmTasks = tasks.filter((task) => task.mode === "warm");
  const latency = {
    cold: latencyStats(coldTasks.map((task) => task.latencyMs)),
    warm: latencyStats(warmTasks.map((task) => task.latencyMs)),
    all: latencyStats(tasks.map((task) => task.latencyMs)),
  };
  const attempts: AttemptReport = {
    ...summarizeAttempts(tasks),
    byMode: {
      cold: summarizeAttempts(coldTasks),
      warm: summarizeAttempts(warmTasks),
    },
  };

  const complete = reasons.length === 0;
  let usage: UsageSummary | undefined;
  let costs: CostBreakdown | undefined;
  let amortization: AmortizationSummary | undefined;
  let costPerAttempt: number | undefined;
  let costPerCorrectAnswer: number | undefined;
  let unamortizedCostPerCorrectAnswer: number | undefined;

  if (complete && rates !== undefined && horizonTasks !== undefined) {
    usage = buildUsage(phases);
    costs = buildCosts(phases, rates);
    const attempted = attempts.attempted;
    const amortizedSetupCost = costs.setupCost * (attempted / horizonTasks);
    const amortizedTotalCost = costs.workloadCost + amortizedSetupCost;
    amortization = {
      horizonTasks,
      setupCost: costs.setupCost,
      setupCostPerTask: costs.setupCost / horizonTasks,
      workloadAttempts: attempted,
      amortizedSetupCost,
      amortizedTotalCost,
    };
    if (attempted > 0) costPerAttempt = amortizedTotalCost / attempted;
    if (attempts.supportedCorrect > 0) {
      costPerCorrectAnswer = amortizedTotalCost / attempts.supportedCorrect;
      unamortizedCostPerCorrectAnswer =
        costs.totalCost / attempts.supportedCorrect;
    }
  }

  return {
    schema: RESOURCE_ACCOUNTING_SCHEMA,
    complete,
    incompleteReasons: reasons,
    latency,
    attempts,
    phases,
    usage,
    resources,
    rates,
    horizonTasks,
    costs,
    amortization,
    costPerAttempt,
    costPerCorrectAnswer,
    unamortizedCostPerCorrectAnswer,
  };
}

export interface ResourceMeterOptions {
  rates: MeterRates;
  horizonTasks: number;
}

/**
 * Deterministic accumulator for callers that record measurements while running
 * a workload. It performs no timing itself; all measurements are supplied.
 */
export class ResourceMeter {
  private readonly rates: MeterRates;
  private readonly horizonTasks: number;
  private readonly phases: Partial<Record<ResourcePhase, PhaseMeasurement>> = {};
  private readonly tasks: TaskAttempt[] = [];
  private resources?: ResourceSnapshot;

  constructor(options: ResourceMeterOptions) {
    this.rates = { ...options.rates };
    this.horizonTasks = options.horizonTasks;
  }

  /** Adds measured phase usage to the running totals for that phase. */
  recordPhase(phase: ResourcePhase, measurement: PhaseMeasurement): this {
    const existing = this.phases[phase];
    if (existing === undefined) {
      this.phases[phase] = { ...measurement };
    } else {
      this.phases[phase] = {
        elapsedMs: existing.elapsedMs + measurement.elapsedMs,
        inputTokens: existing.inputTokens + measurement.inputTokens,
        outputTokens: existing.outputTokens + measurement.outputTokens,
        computeMs: existing.computeMs + measurement.computeMs,
        calls: existing.calls + measurement.calls,
      };
    }
    return this;
  }

  recordTask(attempt: TaskAttempt): this {
    this.tasks.push({
      taskId: attempt.taskId,
      family: attempt.family,
      mode: attempt.mode,
      latencyMs: attempt.latencyMs,
      outcome: attempt.outcome,
    });
    return this;
  }

  /** Records the measured peak resources for the workload (replaces prior values). */
  recordResources(resources: ResourceSnapshot): this {
    this.resources = {
      peakRssMb: resources.peakRssMb,
      diskBytes: resources.diskBytes,
      peakContextTokens: resources.peakContextTokens,
    };
    return this;
  }

  summarize(): ResourceAccountingReport {
    return summarizeResourceAccounting({
      rates: { ...this.rates },
      horizonTasks: this.horizonTasks,
      phases: { ...this.phases },
      tasks: this.tasks.map((task) => ({ ...task })),
      ...(this.resources !== undefined ? { resources: { ...this.resources } } : {}),
    });
  }
}
