/**
 * Wave 55 §7 — hermetic tests for decision-cost.ts: frozen workload, bounded
 * single-lever ablations, q55 scheduling, pack limits, span recovery and
 * displacement, resource accounting, unavailable arms and the bind55 arm seam.
 */

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DECISION_STATES,
  loadDefaultFixtureCorpus,
  type DecisionCandidate,
  type DecisionDocument,
  type DecisionInput,
  type DecisionLabel,
  type LoadedFixtureCorpus,
  type RequiredSpan,
} from "../../decision-support/src/index.ts";
import {
  ARM_IDS,
  DECISION_COST_SCHEMA,
  DecisionCostArmRegistry,
  FROZEN_WORKLOAD55,
  HORIZON_TASKS,
  SYNTHETIC_TARIFF_RATES,
  buildSyntheticTariffPositiveControl,
  createBaselineArmRegistry,
  measureTokens,
  packItems,
  runDecisionCost,
  runDecisionCostCli,
  type DecisionCostArm,
  type RecallBackendFactory,
  type RecallRequestLike,
} from "../src/decision-cost.ts";
import type { MeterRates } from "../src/p55-meter.ts";

const EXPLICIT_RATES: MeterRates = {
  currency: "USD",
  inputPerMillionTokens: 10,
  outputPerMillionTokens: 30,
  computePerSecond: 0.02,
};

function makeFakeBackend(capture?: Array<{ baseId: string; request: RecallRequestLike }>): RecallBackendFactory {
  return (input) => ({
    build: {
      initialLoadMs: 1,
      indexingMs: 1,
      enrichmentMs: 0,
      initialLoadCalls: 1,
      indexingCalls: input.documents.length,
      docTokens: input.documents.reduce((total, doc) => total + measureTokens(doc.text), 0),
      docCount: input.documents.length,
    },
    recall: async (request) => {
      capture?.push({ baseId: input.id, request });
      const k = Number.isInteger(request.k) ? Number(request.k) : 5;
      const items = input.documents.slice(0, Math.max(0, k)).map((doc) => ({
        id: doc.id,
        type: "evidence",
        scopeId: doc.scopeId,
        content: doc.text,
        sourceUri: doc.ref,
      }));
      return { status: "ok", items, instruction: false };
    },
  });
}

function doc(
  id: string,
  scopeId: string,
  role: DecisionDocument["role"],
  subject: string,
  setting: string,
  ref: string,
  text: string,
  extra: Partial<DecisionDocument> = {},
): DecisionDocument {
  return {
    id,
    scopeId,
    role,
    subject,
    setting,
    ref,
    text,
    validAt: 1_000,
    recordedAt: 1_000,
    ...extra,
  };
}

function input(
  id: string,
  options: {
    pairId?: string;
    family?: string;
    organization?: string;
    template?: string;
    subject?: string;
    query?: string;
    scopes?: string[];
    documents?: DecisionDocument[];
  } = {},
): DecisionInput {
  const documents = options.documents ?? [];
  return {
    id,
    family: options.family ?? "workshop-reservation-hours",
    ...(options.pairId !== undefined ? { pairId: options.pairId } : {}),
    organization: options.organization ?? "Org",
    template: options.template ?? "How many hours?",
    subject: options.subject ?? "Project A",
    setting: "workshop-reservation-hours",
    query: options.query ?? "How many hours may my project reserve the workshop?",
    asOfValid: 2_000,
    asOfRecorded: 2_000,
    documents,
    scopes: options.scopes ?? ["scope-a"],
    complete: true,
    k: 5,
    maxTokens: 4096,
  };
}

function label(
  id: string,
  required: RequiredSpan[][],
  options: Partial<DecisionLabel> = {},
): DecisionLabel {
  return {
    id,
    state: "supported",
    subject: options.subject ?? "Project A",
    ...(options.value !== undefined ? { value: options.value } : {}),
    ...(options.unit !== undefined ? { unit: options.unit } : {}),
    ...(options.validAt !== undefined ? { validAt: options.validAt } : {}),
    ...(options.invalidAt !== undefined ? { invalidAt: options.invalidAt } : {}),
    required,
    forbidden: options.forbidden ?? [],
    action: options.action ?? "answer",
    ...options,
  };
}

function makeCorpus(
  routineInputs: DecisionInput[],
  routineLabels: DecisionLabel[],
  hardInputs: DecisionInput[] = [],
  hardLabels: DecisionLabel[] = [],
): LoadedFixtureCorpus {
  return {
    inputs: [...routineInputs, ...hardInputs],
    labels: [...routineLabels, ...hardLabels],
    sets: [
      { name: "pairs", inputs: routineInputs, labels: routineLabels },
      { name: "edges", inputs: hardInputs, labels: hardLabels },
    ],
    issues: [],
    searched: [],
  };
}

function armById(report: Record<string, unknown>, arm: string): Record<string, unknown> {
  const arms = report.arms as Array<Record<string, unknown>>;
  const found = arms.find((entry) => entry.arm === arm);
  if (!found) throw new Error(`missing arm ${arm}`);
  return found;
}

function oracleResolutionArm(labelsById: ReadonlyMap<string, DecisionLabel>): DecisionCostArm {
  return {
    id: "resolution",
    route: "cpu",
    lever: "full_resolution_product",
    status: "measured",
    usesOrdinaryRecall: true,
    execute: (ctx) => {
      const label = labelsById.get(ctx.input.id) as DecisionLabel;
      const firstCollection = label.required[0] ?? [];
      const isUnknown = label.state === "unknown";
      const packedItems = isUnknown
        ? []
        : firstCollection.map((span) => {
            const docRecord = ctx.input.documents.find((d) => d.id === span.documentId);
            const tokens = measureTokens(span.quote);
            return {
              id: span.documentId,
              ...(docRecord ? { scopeId: docRecord.scopeId } : {}),
              content: span.quote,
              tokens,
              role: span.role,
            };
          });
      const candidate: DecisionCandidate = {
        adapter: "resolution",
        status: isUnknown ? "nothing_known" : "ok",
        state: label.state,
        subject: label.subject,
        ...(isUnknown ? {} : {
          ...(label.value !== undefined ? { value: label.value } : {}),
          ...(label.unit !== undefined ? { unit: label.unit } : {}),
          ...(label.validAt !== undefined ? { validAt: label.validAt } : {}),
          ...(label.invalidAt !== undefined ? { invalidAt: label.invalidAt } : {}),
          action: label.action,
          selectedIds: [...new Set(firstCollection.map((span) => span.documentId))],
        }),
        spans: packedItems.map((item) => ({
          documentId: item.id,
          ...(item.scopeId !== undefined ? { scopeId: item.scopeId } : {}),
          quote: item.content,
          role: item.role,
        })),
        items: packedItems.map((item) => ({
          id: item.id,
          type: "evidence",
          ...(item.scopeId !== undefined ? { scopeId: item.scopeId } : {}),
          content: item.content,
        })),
        instruction: false,
      };
      return {
        packedItems,
        candidate,
        status: isUnknown ? "nothing_known" : "ok",
        calls: 1,
        queryInputTokens: measureTokens(ctx.input.query),
      };
    },
  };
}

describe("Wave 55 — decision-cost local baseline", () => {
  let baselineQuick: Record<string, unknown>;

  test("baseline runs on the real W50 ordinary-recall engine on a quick slice", async () => {
    baselineQuick = await runDecisionCost({
      mode: "local",
      quick: true,
      quickRoutinePairs: 1,
      quickHardQuestions: 1,
      timeoutMs: 15_000,
    });
    expect(baselineQuick.schema).toBe(DECISION_COST_SCHEMA);
    expect(baselineQuick.offline).toBe(true);
    const workload = baselineQuick.workload as Record<string, unknown>;
    const digests = workload.digests as Record<string, unknown>;
    expect(digests.matchFrozen).toBe(true);
    expect((workload.separation as Record<string, unknown>).retrievalReceivesLabels).toBe(false);
    const selection = workload.selection as Record<string, unknown>;
    expect(selection.distinctQuestions).toBe(3);
    expect(selection.routineQuestions).toBe(2);
    expect(selection.hardQuestions).toBe(1);
    expect(selection.routineWarmReplicates).toBe(3);
    expect(selection.hardWarmReplicates).toBe(5);

    const schedule = baselineQuick.schedule as Record<string, unknown>;
    expect(schedule.schema).toBe("cortex/q55-order@1");
    expect(schedule.seed).toBe(42);
    expect(schedule.warmupRunsPerArm).toBe(5);
    expect((schedule.validation as { ok: boolean }).ok).toBe(true);
    expect((schedule.cacheIsolation as { verified: boolean; failures: string[] }).verified).toBe(true);
    expect((schedule.cacheIsolation as { failures: string[] }).failures).toEqual([]);

    const merged = armById(baselineQuick, "merged5");
    expect(merged.status).toBe("measured");
    expect(merged.route).toBe("cpu");
    const quality = merged.quality as Record<string, unknown>;
    expect(quality.n).toBe(3);
    expect((quality.supported as Record<string, unknown>).correct).toBe(0);
    expect((quality.outcomes as Record<string, unknown>).attempted).toBe(3);
    const packing = merged.packing as Record<string, unknown>;
    expect(packing.readerLimit).toBe(4096);
    expect(packing.maxTokens).toBe(4096);
    expect(packing.maxMeasuredInputTokens as number).toBeLessThanOrEqual(4096);
    expect(packing.overBudgetRuns).toBe(0);
  });

  test("CLI --local --quick emits machine-readable JSON and writes only when --out is passed", () => {
    const dir = mkdtempSync(join(tmpdir(), "decision-cost-cli-"));
    try {
      const outPath = join(dir, "report.json");
      const before = spawnSync(
        "bun",
        ["--no-env-file", "run", "evals/ops-scale-bench/src/decision-cost.ts", "--local", "--quick", "--json"],
        { cwd: process.cwd(), encoding: "utf8", env: process.env },
      );
      expect(before.status).toBe(0);
      const parsed = JSON.parse(before.stdout) as Record<string, unknown>;
      expect(parsed.schema).toBe(DECISION_COST_SCHEMA);
      expect(parsed.quick).toBe(true);
      expect(outPath && existsSync(outPath)).toBe(false);

      const withOut = spawnSync(
        "bun",
        [
          "--no-env-file",
          "run",
          "evals/ops-scale-bench/src/decision-cost.ts",
          "--local",
          "--quick",
          "--json",
          "--out",
          outPath,
        ],
        { cwd: process.cwd(), encoding: "utf8", env: process.env },
      );
      expect(withOut.status).toBe(0);
      expect(existsSync(outPath)).toBe(true);
      const fromFile = JSON.parse(readFileSync(outPath, "utf8")) as Record<string, unknown>;
      const fromStdout = JSON.parse(withOut.stdout) as Record<string, unknown>;
      expect(fromFile.schema).toBe(DECISION_COST_SCHEMA);
      expect(fromStdout.schema).toBe(DECISION_COST_SCHEMA);
      expect((fromFile.cli as Record<string, unknown>).out).toBe(outPath);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe("Wave 55 — arms, ablations, deeper budget and bind55 seam", () => {
  test("full six-arm comparison runs with injected resolution arm and explicit tariff amortization", async () => {
    const corpus = await loadDefaultFixtureCorpus();
    const labelsById = new Map(corpus.labels.map((item) => [item.id, item]));
    const registry = createBaselineArmRegistry().override(oracleResolutionArm(labelsById));
    const report = await runDecisionCost({
      mode: "local",
      quick: true,
      quickRoutinePairs: 2,
      quickHardQuestions: 2,
      corpus,
      registry,
      backendFactory: makeFakeBackend(),
      rates: EXPLICIT_RATES,
      rateProvenance: "test_explicit_tariff",
      validateDigests: true,
    });
    const arms = report.arms as Array<Record<string, unknown>>;
    expect(arms.map((entry) => entry.arm)).toEqual([...ARM_IDS]);
    for (const entry of arms) {
      expect(entry.status).toBe("measured");
      expect(entry.measured).toBe(true);
    }
    const schedule = report.schedule as Record<string, unknown>;
    expect((schedule.cacheIsolation as { verified: boolean }).verified).toBe(true);

    const resolution = armById(report, "resolution");
    const resolutionQuality = resolution.quality as Record<string, unknown>;
    expect(resolutionQuality.n).toBe(6);
    const supported = resolutionQuality.supported as Record<string, unknown>;
    expect(supported.correct as number).toBeGreaterThan(0);
    expect(supported.correct).toBeLessThanOrEqual(supported.n as number);

    const resolutionAccounting = resolution.accounting as Record<string, unknown>;
    expect(resolutionAccounting.complete).toBe(true);
    expect(resolutionAccounting.incompleteReasons).toEqual([]);
    const costs = resolutionAccounting.costs as Record<string, number>;
    const attempts = resolutionAccounting.attempts as Record<string, unknown>;
    const expectedCost =
      (costs.workloadCost! + costs.setupCost! * ((attempts.attempted as number) / HORIZON_TASKS)) /
      (attempts.supportedCorrect as number);
    expect(resolutionAccounting.costPerCorrectAnswer as number).toBeCloseTo(expectedCost, 10);
    expect(resolution.costPerCorrectAnswer as number).toBeCloseTo(expectedCost, 10);
    expect(resolution.costPerCorrectAnswer as number).toBeGreaterThan(0);
    expect(costs.setupCost as number).toBeGreaterThan(0);
    expect((resolution.quantities as Record<string, number>).inputTokens).toBeGreaterThan(0);

    const pricing = report.pricing as Record<string, unknown>;
    expect(pricing.horizonTasks).toBe(1000);
    expect(pricing.rateProvenance).toBe("test_explicit_tariff");
    expect(pricing.explicitRates).toEqual(EXPLICIT_RATES);
    expect(pricing.quantitiesSeparateFromPrices).toBe(true);
    expect(pricing.noFabricatedZero).toBe(true);

    const comparisons = (report.comparisons as Record<string, unknown>).arms as Record<string, unknown>;
    const resolutionComparison = comparisons.resolution as Record<string, unknown>;
    expect(resolutionComparison.status).toBe("measured");
    expect(resolutionComparison.supportedCorrectDelta as number).toBeGreaterThan(0);
    expect(resolutionComparison.gains as string[]).toContainEqual(
      expect.stringContaining("supported_correct:+"),
    );
    expect(comparisons.merged5).toMatchObject({
      status: "measured",
      gains: [],
      losses: [],
      lossesAsWellAsGainsReported: true,
    });
  });

  test("deeper budget is measured and reported separately from the main budget", async () => {
    const without = await runDecisionCost({
      quick: true,
      quickRoutinePairs: 1,
      quickHardQuestions: 1,
      backendFactory: makeFakeBackend(),
    });
    expect(without.deeperBudget).toMatchObject({
      requested: false,
      status: "not_run",
      budget: null,
      separated: true,
    });
    expect(without.budget).toMatchObject({
      k: 5,
      maxTokens: 4096,
      readerLimit: 4096,
      deeperBudgetSeparate: true,
    });

    const withDeeper = await runDecisionCost({
      quick: true,
      quickRoutinePairs: 1,
      quickHardQuestions: 1,
      deeperBudget: 8192,
      backendFactory: makeFakeBackend(),
    });
    expect(withDeeper.budget).toMatchObject({ maxTokens: 4096, readerLimit: 4096 });
    const deeper = withDeeper.deeperBudget as Record<string, unknown>;
    expect(deeper).toMatchObject({
      requested: true,
      status: "measured",
      budget: 8192,
      separated: true,
      mainBudgetConfig: { k: 5, maxTokens: 4096, readerLimit: 4096 },
      budgetConfig: { k: 5, maxTokens: 8192, readerLimit: 8192 },
    });
    for (const mainArm of withDeeper.arms as Array<Record<string, unknown>>) {
      if (mainArm.status !== "measured") continue;
      expect((mainArm.packing as Record<string, unknown>).maxTokens).toBe(4096);
      expect((mainArm.packing as Record<string, unknown>).readerLimit).toBe(4096);
    }
    const deeperArms = deeper.arms as Array<Record<string, unknown>>;
    expect(deeperArms.find((entry) => entry.arm === "resolution")?.status).toBe("measured");
    for (const arm of deeperArms) {
      if (arm.status !== "measured") continue;
      expect((arm.packing as Record<string, unknown>).maxTokens).toBe(8192);
      expect((arm.packing as Record<string, unknown>).readerLimit).toBe(8192);
      expect((arm.quality as Record<string, unknown>).n).toBe(3);
    }
  });

  test("positive control exercises the full amortized formula with frozen synthetic tariffs", () => {
    const control = buildSyntheticTariffPositiveControl();
    expect(control.rates).toEqual(SYNTHETIC_TARIFF_RATES);
    expect(control.matchesFormula).toBe(true);
    expect(control.formula).toContain("setupCost * attempted / horizonTasks");
    const setupCost = control.setupCost as number;
    const workloadCost = control.workloadCost as number;
    const expected = (workloadCost + setupCost * ((control.attempted as number) / 1000)) / 3;
    expect(control.amortizedSetupCost as number).toBeCloseTo(
      setupCost * ((control.attempted as number) / 1000),
      10,
    );
    expect(control.costPerCorrectAnswer as number).toBeCloseTo(expected, 10);
    expect(control.costPerCorrectAnswer as number).toBeGreaterThan(0);
    expect(control.unamortizedCostPerCorrectAnswer as number).toBeGreaterThan(expected);
  });

  test("bind55 seam can register a product arm via armOverrides and a registry", async () => {
    const corpus = await loadDefaultFixtureCorpus();
    const labelsById = new Map(corpus.labels.map((item) => [item.id, item]));
    const arm = oracleResolutionArm(labelsById);
    const viaOverrides = await runDecisionCost({
      quick: true,
      quickRoutinePairs: 1,
      quickHardQuestions: 1,
      corpus,
      armOverrides: [arm],
      backendFactory: makeFakeBackend(),
    });
    expect(armById(viaOverrides, "resolution").status).toBe("measured");
    const registry = createBaselineArmRegistry();
    expect(registry.has("resolution")).toBe(true);
    expect(registry.get("resolution")?.status).toBe("measured");
    expect(typeof registry.get("resolution")?.createBackend).toBe("function");
    expect(typeof registry.get("resolution")?.execute).toBe("function");
    registry.override(arm);
    expect(registry.get("resolution")?.status).toBe("measured");
    expect(registry.ids()).toEqual([...ARM_IDS]);
    expect(() => new DecisionCostArmRegistry([arm, arm])).toThrow("duplicate");
  });
});

describe("Wave 55 — span recovery, displacement and packing limits", () => {
  test("reports recovered missing required sources and displaced sources against merged5", async () => {
    const defaultA = doc(
      "doc-a-default",
      "scope-recovery",
      "default",
      "*",
      "setting",
      "ref-a-default",
      "General rule allows 2 hours.",
    );
    const requestA = doc(
      "doc-a-request",
      "scope-recovery",
      "request",
      "Project A",
      "setting",
      "ref-a-request",
      "Project A requested 7 hours.",
      { target: "ref-a-default" },
    );
    const grantA = doc(
      "doc-a-grant",
      "scope-recovery",
      "grant",
      "Project A",
      "setting",
      "ref-a-grant",
      "Approved exception grants Project A 5 hours.",
      { target: "ref-a-request" },
    );
    const defaultB = doc(
      "doc-b-default",
      "scope-displace",
      "default",
      "*",
      "setting",
      "ref-b-default",
      "General rule allows 2 hours.",
    );
    const requestsB = [1, 2, 3].map((n) =>
      doc(
        `doc-b-req-${n}`,
        "scope-displace",
        "request",
        "Project B",
        "setting",
        `ref-b-req-${n}`,
        `Project B request ${n} asks for 7 hours.`,
      ),
    );
    const grantB = doc(
      "doc-b-grant",
      "scope-displace",
      "grant",
      "Project B",
      "setting",
      "ref-b-grant",
      "Approved exception grants Project B 5 hours.",
      { target: "ref-b-req-1" },
    );
    const extraB = doc(
      "doc-b-extra",
      "scope-displace",
      "context",
      "*",
      "setting",
      "ref-b-extra",
      "Context note references default.",
      { target: "ref-b-default" },
    );
    const routineInput = input("case-recovery", {
      pairId: "pair-recovery",
      subject: "Project A",
      scopes: ["scope-recovery"],
      documents: [defaultA, requestA, grantA],
    });
    const hardInput = input("case-displace", {
      subject: "Project B",
      scopes: ["scope-displace"],
      documents: [defaultB, ...requestsB, grantB, extraB],
    });
    const routineLabel = label("case-recovery", [
      [
        { role: "default", documentId: "doc-a-default", quote: "General rule allows 2 hours." },
        { role: "grant", documentId: "doc-a-grant", quote: "Approved exception grants Project A 5 hours." },
      ],
    ]);
    const hardLabel = label("case-displace", [
      [
        { role: "default", documentId: "doc-b-default", quote: "General rule allows 2 hours." },
        { role: "grant", documentId: "doc-b-grant", quote: "Approved exception grants Project B 5 hours." },
      ],
    ]);
    const corpus = makeCorpus([routineInput], [routineLabel], [hardInput], [hardLabel]);
    const item = (source: DecisionInput, d: DecisionDocument) => ({
      id: d.id,
      type: "evidence",
      scopeId: d.scopeId,
      content: d.text,
      sourceUri: d.ref,
    });
    const backendFactory: RecallBackendFactory = (source) => ({
      build: {
        initialLoadMs: 1,
        indexingMs: 1,
        enrichmentMs: 0,
        initialLoadCalls: 1,
        indexingCalls: source.documents.length,
        docTokens: source.documents.reduce((t, d) => t + measureTokens(d.text), 0),
        docCount: source.documents.length,
      },
      recall: async (request) => {
        const query = String(request.query);
        if (source.id === "case-recovery") {
          if (query === "ref-a-grant") return { status: "ok", items: [item(source, grantA)] };
          if (query === "ref-a-request") return { status: "ok", items: [item(source, requestA)] };
          if (query !== source.query) return { status: "ok", items: [item(source, defaultA)] };
          return { status: "ok", items: [item(source, defaultA), item(source, requestA)] };
        }
        if (query === "ref-b-extra") return { status: "ok", items: [item(source, extraB)] };
        if (query === "ref-b-grant") return { status: "ok", items: [item(source, grantB)] };
        if (query !== source.query) return { status: "ok", items: [item(source, defaultB)] };
        return {
          status: "ok",
          items: [
            item(source, defaultB),
            ...requestsB.map((d) => item(source, d)),
            item(source, grantB),
          ],
        };
      },
    });
    const report = await runDecisionCost({
      quick: true,
      quickRoutinePairs: 1,
      quickHardQuestions: 1,
      corpus,
      backendFactory,
      validateDigests: false,
    });
    const merged = armById(report, "merged5");
    const mergedSpan = merged.spanAccounting as Record<string, unknown>;
    const mergedRequired = mergedSpan.requiredSpans as Record<string, unknown>;
    expect(mergedRequired.total).toBe(4);
    expect(mergedRequired.survived).toBe(3); // both defaults + grant B
    expect(mergedRequired.byWorkload).toEqual({
      routine: { total: 2, survived: 1, failed: 1 },
      hard: { total: 2, survived: 2, failed: 0 },
    });

    const exact = armById(report, "exact_followup");
    const exactSpan = exact.spanAccounting as Record<string, unknown>;
    const exactRequired = exactSpan.requiredSpans as Record<string, unknown>;
    expect(exactRequired.total).toBe(4);
    expect(exactRequired.survived).toBe(3); // recovered A grant, displaced B grant
    const recovered = exactSpan.recoveredVsBaseline as Record<string, unknown>;
    const displaced = exactSpan.displacedVsBaseline as Record<string, unknown>;
    expect(recovered.count).toBe(1);
    expect(displaced.count).toBe(1);
    const recoveredSpans = recovered.spans as Array<Record<string, unknown>>;
    expect(recoveredSpans[0]).toMatchObject({
      queryId: "case-recovery",
      workload: "routine",
      role: "grant",
      documentId: "doc-a-grant",
    });
    const displacedSpans = displaced.spans as Array<Record<string, unknown>>;
    expect(displacedSpans[0]).toMatchObject({
      queryId: "case-displace",
      workload: "hard",
      role: "grant",
      documentId: "doc-b-grant",
    });
    expect(recovered.byWorkload).toEqual({ routine: 1, hard: 0 });
    expect(displaced.byWorkload).toEqual({ routine: 0, hard: 1 });
    const exactComparison = ((report.comparisons as Record<string, unknown>).arms as Record<string, unknown>)
      .exact_followup as Record<string, unknown>;
    expect(exactComparison.recoveredSpans).toBe(1);
    expect(exactComparison.displacedSpans).toBe(1);
    expect(exactComparison.hasGain).toBe(true);
    expect(exactComparison.hasLoss).toBe(true);
    expect(exactComparison.gains as string[]).toContain("recovered_required_spans:1");
    expect(exactComparison.losses as string[]).toContain("displaced_required_spans:1");
  });

  test("packing never raises the reader cap and reports truncation and measured tokens", () => {
    const items = [
      { id: "doc-1", content: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }, // 10 tokens
      { id: "doc-2", content: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }, // 10 tokens
    ];
    const dropped = packItems(items, { k: 5, maxInputTokens: 15, queryTokens: 5 });
    expect(dropped.packedItems.length).toBe(1);
    expect(dropped.contentTruncated).toBe(false);
    expect(dropped.droppedForBudget).toBe(1);
    expect(dropped.truncated).toBe(true);
    expect(dropped.measuredInputTokens).toBe(15);
    expect(dropped.measuredInputTokens).toBeLessThanOrEqual(15);

    const truncated = packItems(items, { k: 5, maxInputTokens: 8, queryTokens: 4 });
    expect(truncated.packedItems.length).toBe(1);
    expect(truncated.contentTruncated).toBe(true);
    expect(truncated.packedItems[0]?.truncated).toBe(true);
    expect(truncated.packedItems[0]?.content.length).toBe(16);
    expect(truncated.measuredInputTokens).toBe(8);
    expect(truncated.measuredInputTokens).toBeLessThanOrEqual(8);
  });
});

describe("Wave 55 — discriminating negatives", () => {
  test("real resolution arm is measured on CPU while dense and deep stay explicitly unavailable", async () => {
    const report = await runDecisionCost({
      quick: true,
      quickRoutinePairs: 1,
      quickHardQuestions: 1,
      backendFactory: makeFakeBackend(),
    });
    const resolution = armById(report, "resolution");
    expect(resolution.status).toBe("measured");
    expect(resolution.route).toBe("cpu");
    expect(resolution.measured).toBe(true);
    expect(resolution.measuredRuns).toBeGreaterThan(0);
    expect(resolution.quality).not.toBeNull();
    expect((resolution.quality as Record<string, unknown>).n).toBe(3);
    expect(resolution.latency).not.toBeNull();
    expect(resolution.spanAccounting).not.toBeNull();
    expect(resolution.accounting).not.toBeNull();
    expect(resolution.costPerCorrectAnswer).toBeNull(); // no rates supplied
    const routes = report.routes as Record<string, Record<string, unknown>>;
    expect(routes.cpu?.status).toBe("measured");
    expect(routes.cpu?.unavailableArms).toEqual([]);
    expect(routes.cpu?.measuredArms).toEqual([...ARM_IDS]);
    for (const route of ["dense", "deep"] as const) {
      expect(routes[route]?.status).toBe("unavailable");
      expect(routes[route]?.measured).toBe(false);
      expect(String(routes[route]?.reason)).toContain("provider_unavailable");
      const routeArms = routes[route]?.arms as Array<Record<string, unknown>>;
      expect(routeArms.some((entry) => entry.status === "unavailable")).toBe(true);
    }
    expect((routes.deep?.arms as Array<Record<string, unknown>>)[0]).toMatchObject({
      arm: "deep_search",
      status: "unavailable",
    });
  });

  test("explicit unavailable-arm override stays strictly distinct from measured CPU arms", async () => {
    const unavailableResolution: DecisionCostArm = {
      id: "resolution",
      route: "cpu",
      lever: "unavailable_arm_negative_control",
      description: "Injected unavailable negative control for the resolution arm.",
      status: "unavailable",
      unavailableReason: "not_wired",
      execute: undefined,
    };
    const report = await runDecisionCost({
      quick: true,
      quickRoutinePairs: 1,
      quickHardQuestions: 1,
      backendFactory: makeFakeBackend(),
      armOverrides: [unavailableResolution],
    });
    const resolution = armById(report, "resolution");
    expect(resolution).toMatchObject({
      status: "unavailable",
      reason: "not_wired",
      measured: false,
      measuredRuns: 0,
      quality: null,
      latency: null,
      spanAccounting: null,
      accounting: null,
      cost: null,
      costPerCorrectAnswer: null,
    });
    const comparison = ((report.comparisons as Record<string, unknown>).arms as Record<string, unknown>)
      .resolution as Record<string, unknown>;
    expect(comparison).toEqual({
      status: "unavailable",
      reason: "not_wired",
      measured: false,
    });
    const routes = report.routes as Record<string, Record<string, unknown>>;
    expect(routes.cpu?.status).toBe("measured");
    expect(routes.cpu?.measuredArms).toEqual([
      "merged5",
      "fixed_allocation",
      "top20_repacked5",
      "exact_followup",
      "focused_search",
    ]);
    expect(routes.cpu?.unavailableArms).toEqual([
      { arm: "resolution", route: "cpu", status: "unavailable", reason: "not_wired" },
    ]);
    for (const route of ["dense", "deep"] as const) {
      expect(routes[route]?.status).toBe("unavailable");
    }
  });

  test("missing rates or zero supported successes yield null costPerCorrectAnswer, never 0", async () => {
    const noRates = await runDecisionCost({
      quick: true,
      quickRoutinePairs: 1,
      quickHardQuestions: 1,
      backendFactory: makeFakeBackend(),
    });
    const priced = await runDecisionCost({
      quick: true,
      quickRoutinePairs: 1,
      quickHardQuestions: 1,
      backendFactory: makeFakeBackend(),
      rates: EXPLICIT_RATES,
    });
    for (const report of [noRates, priced]) {
      const merged = armById(report, "merged5");
      const quality = merged.quality as Record<string, unknown>;
      expect((quality.supported as Record<string, unknown>).correct).toBe(0);
      expect(merged.costPerCorrectAnswer).toBeNull();
      expect(merged.costPerCorrectAnswer).not.toBe(0);
      const accounting = merged.accounting as Record<string, unknown>;
      expect(accounting.costPerCorrectAnswer ?? null).toBeNull();
      expect(accounting.costPerCorrectAnswer).not.toBe(0);
      expect((merged.cost as Record<string, unknown>).costPerCorrectAnswer ?? null).toBeNull();
      const quantities = merged.quantities as Record<string, number>;
      expect(quantities.inputTokens).toBeGreaterThan(0);
      expect(quantities.computeSeconds).toBeGreaterThanOrEqual(0);
    }
    const noRatesMerged = armById(noRates, "merged5");
    const noRatesPricing = (noRatesMerged.accounting as Record<string, unknown>);
    expect(noRatesPricing.complete).toBe(false);
    expect(noRatesPricing.incompleteReasons).toEqual(["missing_rates"]);
    expect(noRatesPricing.usage).toBeUndefined();
    expect((noRates.pricing as Record<string, unknown>).priceSource).toBeNull();
    expect((noRates.pricing as Record<string, unknown>).explicitRates).toBeNull();
    expect((noRates.pricing as Record<string, unknown>).rateProvenance).toBe("none");

    const pricedMerged = armById(priced, "merged5");
    const pricedAccounting = pricedMerged.accounting as Record<string, unknown>;
    expect(pricedAccounting.complete).toBe(true);
    expect(pricedAccounting.costs).toBeDefined();
    expect(pricedAccounting.amortization).toBeDefined();
    expect(pricedAccounting.costPerAttempt as number).toBeGreaterThan(0);
    expect(pricedAccounting.costPerCorrectAnswer ?? null).toBeNull();
    expect((priced.pricing as Record<string, unknown>).explicitRates).toEqual(EXPLICIT_RATES);
  });

  test("timeouts stay in the attempted-task denominator and supported correct n is not inflated by repetitions", async () => {
    const corpus = await loadDefaultFixtureCorpus();
    const timeoutBase = "pair-01-a";
    const timeoutArm: DecisionCostArm = {
      id: "focused_search",
      route: "cpu",
      lever: "timeout_probe",
      status: "measured",
      usesOrdinaryRecall: false,
      execute: (ctx) => {
        if (ctx.baseId === timeoutBase) return new Promise(() => {});
        return { status: "ok", packedItems: [] };
      },
    };
    const report = await runDecisionCost({
      quick: true,
      quickRoutinePairs: 2,
      quickHardQuestions: 2,
      corpus,
      armOverrides: [timeoutArm],
      timeoutMs: 10,
      validateDigests: true,
    });
    const arm = armById(report, "focused_search");
    const quality = arm.quality as Record<string, unknown>;
    expect(quality.n).toBe(6);
    expect(quality.distinctN).toBe(6);
    expect(quality.repetitionObservationCount).toBe(28);
    const outcomes = quality.outcomes as Record<string, number>;
    expect(outcomes.attempted).toBe(6);
    expect(outcomes.timeouts).toBe(1);
    expect(outcomes.errors).toBe(0);
    const accounting = arm.accounting as Record<string, unknown>;
    const attempts = accounting.attempts as Record<string, number>;
    expect(attempts.attempted).toBe(6);
    expect(attempts.timeouts).toBe(1);
    expect(attempts.successRate).toBe(0);
    expect(attempts.timeoutRate).toBeCloseTo(1 / 6, 10);
    expect(accounting.complete).toBe(false); // no rates supplied
    const sched = arm.schedule as Record<string, number>;
    expect(sched.warmRuns).toBe(22);
    expect(sched.routineWarmRuns).toBe(12);
    expect(sched.hardWarmRuns).toBe(10);
    expect(sched.coldRuns).toBe(6);
    const latency = arm.latency as {
      warm?: { count?: number; byWorkload?: Record<string, { count?: number }> };
      cold?: { count?: number };
      warmup?: { count?: number };
    };
    expect(latency.warm?.count).toBe(22);
    expect(latency.cold?.count).toBe(6);
    expect(latency.warmup?.count).toBe(5);
    expect(latency.warm?.byWorkload?.routine?.count).toBe(12);
    expect(latency.warm?.byWorkload?.hard?.count).toBe(10);
    expect(arm.costPerCorrectAnswer).toBeNull();
  });

  test("warm caches are reused per arm and cold caches reset per run with strict isolation", async () => {
    const touched: Array<{ arm: string; temperature: string; phase: string; cache: Map<string, unknown> }> = [];
    const probeArm = (id: string): DecisionCostArm => ({
      id,
      route: "cpu",
      lever: "cache_probe",
      status: "measured",
      usesOrdinaryRecall: false,
      execute: (ctx) => {
        touched.push({
          arm: id,
          temperature: ctx.run.temperature,
          phase: ctx.run.phase,
          cache: ctx.cache,
        });
        return { status: "ok", packedItems: [] };
      },
    });
    const report = await runDecisionCost({
      quick: true,
      quickRoutinePairs: 1,
      quickHardQuestions: 1,
      armOverrides: [probeArm("fixed_allocation"), probeArm("exact_followup")],
      backendFactory: makeFakeBackend(),
    });
    for (const armId of ["fixed_allocation", "exact_followup"]) {
      const warm = touched.filter((entry) => entry.arm === armId && entry.temperature === "warm");
      const cold = touched.filter((entry) => entry.arm === armId && entry.temperature === "cold");
      expect(warm.length).toBeGreaterThan(0);
      expect(cold.length).toBe(3);
      expect(new Set(warm.map((entry) => entry.cache)).size).toBe(1);
      expect(new Set(cold.map((entry) => entry.cache)).size).toBe(cold.length);
      const warmMap = warm[0]?.cache as Map<string, unknown>;
      expect(cold.some((entry) => entry.cache === warmMap)).toBe(false);
    }
    const fixedWarm = touched.find((e) => e.arm === "fixed_allocation" && e.temperature === "warm")?.cache;
    const exactWarm = touched.find((e) => e.arm === "exact_followup" && e.temperature === "warm")?.cache;
    expect(fixedWarm).not.toBe(exactWarm);
    const allColdMaps = touched.filter((e) => e.temperature === "cold").map((e) => e.cache);
    expect(new Set(allColdMaps).size).toBe(allColdMaps.length);
    const schedCache = armById(report, "merged5").schedule as Record<string, unknown>;
    const cache = schedCache.cache as Record<string, unknown>;
    expect(cache.warmMapCount).toBe(1);
    expect(cache.coldMapCount).toBe(3);
    expect(cache.coldResets).toBe(3);
    expect(cache.warmCacheMisses).toBe(3);
    expect(cache.warmCacheHits).toBe(13); // 16 warm runs (11 measured + 5 warmup) - 3 misses
    expect(schedCache.coldRuns).toBe(3);
    expect((report.schedule as Record<string, unknown>).cacheIsolation).toMatchObject({
      verified: true,
      perArmNamespaces: true,
      coldResetOnEachReplicate: true,
      failures: [],
    });
  });

  test("labels, evaluator IDs and task categories never reach retrieval requests", async () => {
    const leakDoc = doc(
      "doc-leak-default",
      "scope-leak",
      "default",
      "*",
      "LEAK_SETTING_46",
      "ref-leak-default",
      "Policy text REQUIRED_LEAK_QUOTE_47 with safe words.",
    );
    const leakInput = input("LEAK_ID_41", {
      pairId: "LEAK_PAIR_42",
      family: "LEAK_FAMILY_43",
      organization: "LEAK_ORG_44",
      template: "LEAK_TEMPLATE_45",
      subject: "Subject LeakCheck",
      query: "What allowance applies to Subject LeakCheck?",
      scopes: ["scope-leak"],
      documents: [leakDoc],
    });
    const leakLabel = label(
      "LEAK_ID_41",
      [[{ role: "default", documentId: "doc-leak-default", quote: "REQUIRED_LEAK_QUOTE_47" }]],
      {
        subject: "Subject LeakCheck",
        value: "LEAK_VALUE_48",
        unit: "hours",
        forbidden: ["LEAK_FORBIDDEN_49"],
      },
    );
    const corpus = makeCorpus([leakInput], [leakLabel]);
    const captured: Array<{ baseId: string; request: RecallRequestLike }> = [];
    await runDecisionCost({
      quick: true,
      quickRoutinePairs: 1,
      quickHardQuestions: 0,
      corpus,
      backendFactory: makeFakeBackend(captured),
      validateDigests: false,
    });
    expect(captured.length).toBeGreaterThan(0);
    const allowedKeys = new Set([
      "scopeId",
      "scopeIds",
      "query",
      "k",
      "maxTokens",
      "asOfValid",
      "asOfRecorded",
    ]);
    const forbiddenMarkers = [
      "LEAK_ID_41",
      "LEAK_PAIR_42",
      "LEAK_FAMILY_43",
      "LEAK_ORG_44",
      "LEAK_TEMPLATE_45",
      "LEAK_SETTING_46",
      "REQUIRED_LEAK_QUOTE_47",
      "LEAK_VALUE_48",
      "LEAK_FORBIDDEN_49",
      "doc-leak-default",
    ];
    for (const entry of captured) {
      for (const key of Object.keys(entry.request)) {
        expect(allowedKeys.has(key)).toBe(true);
      }
      const serialized = JSON.stringify(entry.request);
      for (const marker of forbiddenMarkers) {
        expect(serialized.includes(marker)).toBe(false);
      }
      expect(entry.request.k).toBeGreaterThanOrEqual(1);
      expect(entry.request.maxTokens).toBe(4096);
    }
  });
});
