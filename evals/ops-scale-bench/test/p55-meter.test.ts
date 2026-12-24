/**
 * Wave 55 (§7.4) — hermetic tests for resource accounting:
 * latency (cold/warm median + tail), usage, retries, indexing amortization,
 * peak resources and cost per correct answer.
 *
 * Negative controls cover zero supported successes and incomplete accounting
 * (missing phases/usage/rates/resources/horizon and invalid tasks), each of
 * which must yield `costPerCorrectAnswer: undefined`, never 0.
 */

import { describe, expect, test } from "bun:test";

import {
  RESOURCE_ACCOUNTING_SCHEMA,
  RESOURCE_PHASES,
  ResourceMeter,
  summarizeResourceAccounting,
  type MeterRates,
  type PhaseMeasurement,
  type ResourceAccountingInput,
  type TaskAttempt,
} from "../src/p55-meter.ts";

const RATES: MeterRates = {
  currency: "USD",
  inputPerMillionTokens: 2,
  outputPerMillionTokens: 6,
  computePerSecond: 0.05,
};

const HORIZON_TASKS = 100;

function makePhases(): Record<(typeof RESOURCE_PHASES)[number], PhaseMeasurement> {
  return {
    initialLoad: {
      elapsedMs: 100,
      inputTokens: 0,
      outputTokens: 0,
      computeMs: 500,
      calls: 1,
    },
    indexing: {
      elapsedMs: 2_000,
      inputTokens: 100_000,
      outputTokens: 0,
      computeMs: 10_000,
      calls: 1,
    },
    enrichment: {
      elapsedMs: 1_500,
      inputTokens: 200_000,
      outputTokens: 40_000,
      computeMs: 5_000,
      calls: 1,
    },
    search: {
      elapsedMs: 400,
      inputTokens: 1_000,
      outputTokens: 0,
      computeMs: 200,
      calls: 5,
    },
    rerank: {
      elapsedMs: 150,
      inputTokens: 5_000,
      outputTokens: 0,
      computeMs: 300,
      calls: 5,
    },
    generation: {
      elapsedMs: 900,
      inputTokens: 20_000,
      outputTokens: 5_000,
      computeMs: 800,
      calls: 5,
    },
    retries: {
      elapsedMs: 250,
      inputTokens: 4_000,
      outputTokens: 1_000,
      computeMs: 200,
      calls: 2,
    },
    maintenance: {
      elapsedMs: 600,
      inputTokens: 0,
      outputTokens: 0,
      computeMs: 1_000,
      calls: 1,
    },
  };
}

function makeTasks(): TaskAttempt[] {
  return [
    {
      taskId: "pair-01-a",
      family: "workshops",
      mode: "warm",
      latencyMs: 100,
      outcome: "supported_correct",
    },
    {
      taskId: "pair-01-b",
      family: "workshops",
      mode: "warm",
      latencyMs: 200,
      outcome: "supported_correct",
    },
    {
      taskId: "edge-01",
      family: "workshops",
      mode: "cold",
      latencyMs: 300,
      outcome: "supported_correct",
    },
    {
      taskId: "edge-02",
      family: "maintenance",
      mode: "cold",
      latencyMs: 400,
      outcome: "supported_incorrect",
    },
    {
      taskId: "edge-03",
      family: "maintenance",
      mode: "warm",
      latencyMs: 500,
      outcome: "timeout",
    },
  ];
}

function makeInput(overrides: ResourceAccountingInput = {}): ResourceAccountingInput {
  return {
    rates: { ...RATES },
    horizonTasks: HORIZON_TASKS,
    phases: makePhases(),
    tasks: makeTasks(),
    resources: {
      peakRssMb: 512.5,
      diskBytes: 1_073_741_824,
      peakContextTokens: 8_192,
    },
    ...overrides,
  };
}

describe("Wave 55 — resource accounting", () => {
  test("breaks out phase latency, usage, retries, resources, amortization and cost per correct answer", () => {
    const report = summarizeResourceAccounting(makeInput());

    expect(report.schema).toBe(RESOURCE_ACCOUNTING_SCHEMA);
    expect(report.schema).toBe("cortex/resource-accounting@1");
    expect(report.complete).toBe(true);
    expect(report.incompleteReasons).toEqual([]);
    expect(report.horizonTasks).toBe(100);
    expect(report.rates).toEqual(RATES);

    // Cold and warm latency are measured separately; both include median + tail.
    expect(report.latency.cold).toEqual({
      count: 2,
      minMs: 300,
      medianMs: 350,
      p95Ms: 395,
      maxMs: 400,
      meanMs: 350,
    });
    expect(report.latency.warm.count).toBe(3);
    expect(report.latency.warm.medianMs).toBeCloseTo(200, 10);
    expect(report.latency.warm.p95Ms).toBeCloseTo(470, 10);
    expect(report.latency.warm.meanMs).toBeCloseTo(800 / 3, 10);
    expect(report.latency.all.count).toBe(5);
    expect(report.latency.all.medianMs).toBe(300);
    expect(report.latency.all.p95Ms).toBeCloseTo(480, 10);
    expect(report.latency.all.maxMs).toBe(500);
    expect(report.latency.all.meanMs).toBe(300);

    // Timeouts stay in attempted tasks and outcome-by-mode denominators.
    expect(report.attempts).toEqual({
      attempted: 5,
      supportedCorrect: 3,
      supportedIncorrect: 1,
      abstained: 0,
      timeouts: 1,
      errors: 0,
      successRate: 3 / 5,
      timeoutRate: 1 / 5,
      byMode: {
        cold: {
          attempted: 2,
          supportedCorrect: 1,
          supportedIncorrect: 1,
          abstained: 0,
          timeouts: 0,
          errors: 0,
          successRate: 0.5,
          timeoutRate: 0,
        },
        warm: {
          attempted: 3,
          supportedCorrect: 2,
          supportedIncorrect: 0,
          abstained: 0,
          timeouts: 1,
          errors: 0,
          successRate: 2 / 3,
          timeoutRate: 1 / 3,
        },
      },
    });

    // Every phase is present with setup/workload split and its usage.
    expect(Object.keys(report.phases).sort()).toEqual([...RESOURCE_PHASES].sort());
    expect(report.phases.initialLoad?.kind).toBe("setup");
    expect(report.phases.indexing?.kind).toBe("setup");
    expect(report.phases.enrichment?.kind).toBe("setup");
    expect(report.phases.search?.kind).toBe("workload");
    expect(report.phases.rerank?.kind).toBe("workload");
    expect(report.phases.generation?.kind).toBe("workload");
    expect(report.phases.retries?.kind).toBe("workload");
    expect(report.phases.maintenance?.kind).toBe("workload");
    expect(report.phases.indexing?.elapsedMs).toBe(2_000);
    expect(report.phases.indexing?.calls).toBe(1);
    expect(report.phases.generation?.usage).toEqual({
      inputTokens: 20_000,
      outputTokens: 5_000,
      totalTokens: 25_000,
      computeMs: 800,
    });

    // Token/compute quantities are separate from prices.
    expect(report.usage).toEqual({
      inputTokens: 330_000,
      outputTokens: 46_000,
      totalTokens: 376_000,
      computeMs: 18_000,
      computeSeconds: 18,
      retries: 2,
    });
    expect(report.resources).toEqual({
      peakRssMb: 512.5,
      diskBytes: 1_073_741_824,
      peakContextTokens: 8_192,
    });

    // Per-phase prices and totals.
    expect(report.costs?.currency).toBe("USD");
    expect(report.costs?.byPhase.initialLoad.totalCost).toBeCloseTo(0.025, 12);
    expect(report.costs?.byPhase.indexing.totalCost).toBeCloseTo(0.7, 12);
    expect(report.costs?.byPhase.enrichment.totalCost).toBeCloseTo(0.89, 12);
    expect(report.costs?.byPhase.search.totalCost).toBeCloseTo(0.012, 12);
    expect(report.costs?.byPhase.rerank.totalCost).toBeCloseTo(0.025, 12);
    expect(report.costs?.byPhase.generation.totalCost).toBeCloseTo(0.11, 12);
    expect(report.costs?.byPhase.retries.totalCost).toBeCloseTo(0.024, 12);
    expect(report.costs?.byPhase.maintenance.totalCost).toBeCloseTo(0.05, 12);
    expect(report.costs?.inputTokenCost).toBeCloseTo(0.66, 12);
    expect(report.costs?.outputTokenCost).toBeCloseTo(0.276, 12);
    expect(report.costs?.computeCost).toBeCloseTo(0.9, 12);
    expect(report.costs?.setupCost).toBeCloseTo(1.615, 12);
    expect(report.costs?.workloadCost).toBeCloseTo(0.221, 12);
    expect(report.costs?.totalCost).toBeCloseTo(1.836, 12);

    // Fixed amortization horizon allocates setup across the 5 attempted tasks.
    expect(report.amortization?.horizonTasks).toBe(100);
    expect(report.amortization?.setupCost).toBeCloseTo(1.615, 12);
    expect(report.amortization?.setupCostPerTask).toBeCloseTo(0.01615, 12);
    expect(report.amortization?.workloadAttempts).toBe(5);
    expect(report.amortization?.amortizedSetupCost).toBeCloseTo(0.08075, 12);
    expect(report.amortization?.amortizedTotalCost).toBeCloseTo(0.30175, 12);
    expect(report.costPerAttempt).toBeCloseTo(0.06035, 12);
    expect(report.costPerCorrectAnswer).toBeCloseTo(0.30175 / 3, 12);
    expect(report.unamortizedCostPerCorrectAnswer).toBeCloseTo(1.836 / 3, 12);

    // Longer fixed horizon changes amortization, not workload cost.
    const longerHorizon = summarizeResourceAccounting(
      makeInput({ horizonTasks: 200 }),
    );
    expect(longerHorizon.costs?.workloadCost).toBeCloseTo(0.221, 12);
    expect(longerHorizon.amortization?.setupCostPerTask).toBeCloseTo(0.008075, 12);
    expect(longerHorizon.costPerCorrectAnswer).toBeCloseTo(
      (0.221 + 1.615 * (5 / 200)) / 3,
      12,
    );
  });

  test("zero supported successes yield undefined, not a free result, while timeouts stay attempted", () => {
    const report = summarizeResourceAccounting(
      makeInput({
        tasks: [
          {
            taskId: "pair-01-a",
            family: "workshops",
            mode: "cold",
            latencyMs: 120,
            outcome: "supported_incorrect",
          },
          {
            taskId: "pair-01-b",
            family: "workshops",
            mode: "warm",
            latencyMs: 80,
            outcome: "abstained",
          },
          {
            taskId: "edge-01",
            family: "maintenance",
            mode: "cold",
            latencyMs: 900,
            outcome: "timeout",
          },
        ],
      }),
    );

    expect(report.complete).toBe(true);
    expect(report.attempts.attempted).toBe(3);
    expect(report.attempts.timeouts).toBe(1);
    expect(report.attempts.supportedCorrect).toBe(0);
    expect(report.attempts.successRate).toBe(0);
    expect(report.attempts.timeoutRate).toBeCloseTo(1 / 3, 12);
    expect(report.latency.cold.count).toBe(2);
    expect(report.latency.cold.maxMs).toBe(900);
    expect(report.latency.warm.count).toBe(1);
    expect(report.costPerAttempt).toBeCloseTo((0.221 + 1.615 * (3 / 100)) / 3, 12);
    expect(report.costPerCorrectAnswer).toBeUndefined();
    expect(report.unamortizedCostPerCorrectAnswer).toBeUndefined();
    expect(report.costPerCorrectAnswer).not.toBe(0);

    const empty = summarizeResourceAccounting(makeInput({ tasks: [] }));
    expect(empty.complete).toBe(true);
    expect(empty.attempts.attempted).toBe(0);
    expect(empty.attempts.successRate).toBeUndefined();
    expect(empty.attempts.timeoutRate).toBeUndefined();
    expect(empty.latency.cold).toEqual({ count: 0 });
    expect(empty.latency.warm).toEqual({ count: 0 });
    expect(empty.costPerAttempt).toBeUndefined();
    expect(empty.costPerCorrectAnswer).toBeUndefined();
    expect(empty.unamortizedCostPerCorrectAnswer).toBeUndefined();
  });

  test("incomplete accounting yields complete=false and undefined costs for every missing or invalid component", () => {
    const cases: Array<{
      name: string;
      mutate: (input: ResourceAccountingInput) => void;
      reason: string;
    }> = [
      {
        name: "missing phase",
        mutate: (input) => {
          const phases = input.phases as Record<string, PhaseMeasurement>;
          delete phases.generation;
        },
        reason: "missing_phase:generation",
      },
      {
        name: "missing phase usage",
        mutate: (input) => {
          input.phases = input.phases ?? {};
          (input.phases.search as unknown as Record<string, unknown>).inputTokens =
            undefined;
        },
        reason: "invalid_phase:search:inputTokens",
      },
      {
        name: "negative phase compute",
        mutate: (input) => {
          input.phases = input.phases ?? {};
          const generation = input.phases.generation;
          if (generation !== undefined) generation.computeMs = -1;
        },
        reason: "invalid_phase:generation:computeMs",
      },
      {
        name: "missing phases map",
        mutate: (input) => {
          input.phases = undefined;
        },
        reason: "missing_phases",
      },
      {
        name: "missing rate",
        mutate: (input) => {
          input.rates = { ...RATES, computePerSecond: undefined as unknown as number };
        },
        reason: "invalid_rate:computePerSecond",
      },
      {
        name: "missing rates",
        mutate: (input) => {
          input.rates = undefined;
        },
        reason: "missing_rates",
      },
      {
        name: "missing resource",
        mutate: (input) => {
          input.resources = {
            peakRssMb: 512.5,
            diskBytes: 1024,
            peakContextTokens: undefined as unknown as number,
          };
        },
        reason: "invalid_resources:peakContextTokens",
      },
      {
        name: "invalid horizon",
        mutate: (input) => {
          input.horizonTasks = 0;
        },
        reason: "invalid_horizon",
      },
      {
        name: "invalid task",
        mutate: (input) => {
          const tasks = input.tasks ?? [];
          if (tasks[0] !== undefined) {
            (tasks[0] as unknown as Record<string, unknown>).latencyMs = -5;
          }
        },
        reason: "invalid_task:0",
      },
      {
        name: "missing tasks",
        mutate: (input) => {
          input.tasks = undefined;
        },
        reason: "missing_tasks",
      },
    ];

    for (const item of cases) {
      const input = makeInput();
      item.mutate(input);
      const report = summarizeResourceAccounting(input);
      expect(report.complete, item.name).toBe(false);
      expect(report.incompleteReasons, item.name).toContain(item.reason);
      expect(report.costPerCorrectAnswer, item.name).toBeUndefined();
      expect(report.unamortizedCostPerCorrectAnswer, item.name).toBeUndefined();
      expect(report.costPerAttempt, item.name).toBeUndefined();
      expect(report.costs, item.name).toBeUndefined();
      expect(report.amortization, item.name).toBeUndefined();
      expect(report.usage, item.name).toBeUndefined();
    }

    const nullReport = summarizeResourceAccounting(
      null as unknown as ResourceAccountingInput,
    );
    expect(nullReport.complete).toBe(false);
    expect(nullReport.costPerCorrectAnswer).toBeUndefined();

    // Measured zeros are valid accounting, unlike missing fields.
    const zeroPhase = summarizeResourceAccounting(
      makeInput({
        phases: {
          ...makePhases(),
          generation: {
            elapsedMs: 0,
            inputTokens: 0,
            outputTokens: 0,
            computeMs: 0,
            calls: 0,
          },
        },
      }),
    );
    expect(zeroPhase.complete).toBe(true);
    expect(zeroPhase.phases.generation?.usage.totalTokens).toBe(0);
    expect(zeroPhase.costPerCorrectAnswer).toBeDefined();
  });

  test("ResourceMeter accumulates phase measurements, tasks and resources deterministically", () => {
    const meter = new ResourceMeter({ rates: RATES, horizonTasks: HORIZON_TASKS });
    const phases = makePhases();
    for (const phase of RESOURCE_PHASES) {
      if (phase === "search") {
        // Split usage across calls; the meter sums it.
        meter.recordPhase("search", {
          elapsedMs: 150,
          inputTokens: 400,
          outputTokens: 0,
          computeMs: 80,
          calls: 2,
        });
        meter.recordPhase("search", {
          elapsedMs: 250,
          inputTokens: 600,
          outputTokens: 0,
          computeMs: 120,
          calls: 3,
        });
      } else {
        meter.recordPhase(phase, phases[phase]);
      }
    }
    for (const task of makeTasks()) meter.recordTask(task);

    const beforeResources = meter.summarize();
    expect(beforeResources.complete).toBe(false);
    expect(beforeResources.incompleteReasons).toContain("missing_resources");
    expect(beforeResources.costPerCorrectAnswer).toBeUndefined();
    expect(beforeResources.phases.search?.usage.inputTokens).toBe(1_000);

    meter.recordResources({
      peakRssMb: 512.5,
      diskBytes: 1_073_741_824,
      peakContextTokens: 8_192,
    });
    const report = meter.summarize();
    expect(report).toEqual(summarizeResourceAccounting(makeInput()));
  });
});
