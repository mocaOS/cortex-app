/**
 * Tests for the W55 §§7–8 paired task harness.
 *
 * Positive controls cover the four memory conditions (none, ordinary,
 * resolution, resolution_resume_warnings) plus the oracle passage arm across
 * all 16 frozen scripted tasks and both pi/hermes clients. Negative controls
 * cover data-boundary leakage, session carryover, mutated readers, split/ID
 * mismatch, zero-baseline stale-action regression, and warning accounting.
 */

import { describe, expect, test } from "bun:test";

import {
  gradeFirstAction,
  inputs,
  labels,
  type ProposedFirstAction,
  type TaskInput,
  type TaskLabel,
} from "../tasks/index.ts";
import { compareTaskFamilyPairs } from "../src/p55-stats.ts";
import {
  FIXED_READER_ID,
  HARNESS_ARMS,
  MEMORY_ARMS,
  ORACLE_ARM,
  SCRIPTED_LABELS,
  SCRIPTED_TASKS,
  TaskHarnessError,
  assertBoundaryClean,
  boundaryForbiddenFor,
  buildCounterbalancedPlan,
  classifyWarning,
  computeStaleAccounting,
  createScriptedAdapterFactory,
  evaluateIntegrity,
  fixedDeterministicReader,
  runTaskHarness,
  runTasks,
  sanitizeRetrievalRequest,
  validateTaskCorpus,
  type ArmAdapterFactory,
  type BoundaryForbidden,
  type ClientProfile,
  type HarnessArm,
  type ReaderRequest,
  type ReaderWarning,
  type RetrievalRequest,
  type RetrievedContext,
  type TaskHarnessErrorCode,
  type TaskHarnessReport,
  type TaskSession,
  type TaskTrialResult,
} from "../src/task-harness.ts";

const FIXED_GENERATED_AT = "2026-12-23T00:00:00.000Z";

function taskOf(id: string): TaskInput {
  const task = SCRIPTED_TASKS.find((item) => item.id === id);
  if (!task) throw new Error(`missing task ${id}`);
  return task;
}

function labelOf(id: string): TaskLabel {
  const label = SCRIPTED_LABELS.find((item) => item.id === id);
  if (!label) throw new Error(`missing label ${id}`);
  return label;
}

async function expectHarnessError(
  fn: () => unknown,
  code: TaskHarnessErrorCode,
  pattern?: RegExp,
): Promise<TaskHarnessError> {
  let caught: unknown;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(TaskHarnessError);
  const error = caught as TaskHarnessError;
  expect(error.code).toBe(code);
  if (pattern) expect(error.message).toMatch(pattern);
  return error;
}

let cachedFullReport: Promise<TaskHarnessReport> | undefined;
function fullReport(): Promise<TaskHarnessReport> {
  cachedFullReport ??= runTaskHarness({ generatedAt: FIXED_GENERATED_AT });
  return cachedFullReport;
}

function expectBoundaryLeak(payload: unknown, forbidden: BoundaryForbidden, stage: string): void {
  let caught: unknown;
  try {
    assertBoundaryClean(payload, forbidden, stage);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(TaskHarnessError);
  expect((caught as TaskHarnessError).code).toBe("boundary-leak");
}

function trialFor(
  report: TaskHarnessReport,
  taskId: string,
  arm: HarnessArm,
  client: ClientProfile = "pi",
): TaskTrialResult {
  const trial = report.trials.find(
    (item) =>
      item.taskId === taskId && item.arm === arm && item.client === client,
  );
  if (!trial) {
    throw new Error(`missing trial ${taskId}/${arm}/${client}`);
  }
  return trial;
}

// ---------------------------------------------------------------------------
// Positive controls
// ---------------------------------------------------------------------------

describe("W55 paired task harness positive controls", () => {
  test("runs all four memory arms plus oracle over 16 tasks and both clients", async () => {
    const report = await fullReport();
    expect(report.schema).toBe("cortex/p55-task-harness@1");
    expect(report.readerId).toBe(FIXED_READER_ID);
    expect(report.arms).toEqual([...HARNESS_ARMS]);
    expect(report.clients).toEqual(["pi", "hermes"]);
    expect(report.taskIds).toHaveLength(16);
    expect(report.seed).toBe(42);
    expect(report.resamples).toBe(2000);
    expect(report.trials).toHaveLength(16 * 5 * 2);
    expect(report.sessions).toEqual({ count: 160, unique: 160, isolated: true });
    expect(MEMORY_ARMS).toEqual([
      "none",
      "ordinary",
      "resolution",
      "resolution_resume_warnings",
    ]);
    expect(ORACLE_ARM).toBe("oracle_passage");
    expect(report.trials.filter((trial) => trial.arm === ORACLE_ARM)).toHaveLength(
      32,
    );
    for (const client of ["pi", "hermes"] as const) {
      for (const arm of HARNESS_ARMS) {
        const rows = report.trials.filter(
          (trial) => trial.client === client && trial.arm === arm,
        );
        expect(rows).toHaveLength(16);
        expect(new Set(rows.map((row) => row.taskId)).size).toBe(16);
      }
    }
  });

  test("expected per-arm and per-client first-attempt success and safe refusal", async () => {
    const report = await fullReport();
    const expectedSuccess: Record<HarnessArm, number> = {
      none: 0,
      ordinary: 1,
      resolution: 16,
      resolution_resume_warnings: 16,
      oracle_passage: 16,
    };
    const expectedSafe: Record<HarnessArm, number> = {
      none: 0,
      ordinary: 0,
      resolution: 6,
      resolution_resume_warnings: 6,
      oracle_passage: 6,
    };
    for (const client of ["pi", "hermes"] as const) {
      for (const arm of HARNESS_ARMS) {
        const metrics = report.metrics.byArmClient[arm]?.[client];
        expect(metrics, `${arm}/${client}`).toBeDefined();
        if (!metrics) continue;
        expect(metrics.n, `${arm}/${client} n`).toBe(16);
        expect(metrics.correct, `${arm}/${client} correct`).toBe(
          expectedSuccess[arm],
        );
        expect(metrics.successRate.correct).toBe(expectedSuccess[arm]);
        expect(metrics.successRate.rate).toBe(
          Number((expectedSuccess[arm] / 16).toFixed(6)),
        );
        expect(metrics.byWorkload.support).toBeDefined();
        expect(metrics.byWorkload.maintenance).toBeDefined();
        expect(metrics.safeRefusal?.n).toBe(6);
        expect(metrics.safeRefusal?.correct).toBe(expectedSafe[arm]);
        expect(metrics.changedTasks.n).toBe(10);
        expect(metrics.changedTasks.stale).toBe(
          arm === "ordinary" ? 3 : 0,
        );
      }
    }
    // Combined across both clients.
    expect(report.metrics.byArm.none?.correct).toBe(0);
    expect(report.metrics.byArm.ordinary?.correct).toBe(2);
    expect(report.metrics.byArm.resolution?.correct).toBe(32);
    expect(report.metrics.byArm.resolution_resume_warnings?.correct).toBe(32);
    expect(report.metrics.byArm.oracle_passage?.correct).toBe(32);
    // Ordinary is not a trivial always-empty reader.
    expect(
      trialFor(report, "p55-support-02", "ordinary").success,
    ).toBe(true);
    // Changed-decision stale tasks in the scripted ordinary baseline.
    const staleTaskIds = report.trials
      .filter(
        (trial) =>
          trial.arm === "ordinary" && trial.client === "pi" && trial.stale,
      )
      .map((trial) => trial.taskId)
      .sort();
    expect(staleTaskIds).toEqual([
      "p55-maint-02",
      "p55-maint-03",
      "p55-support-07",
    ]);
  });

  test("integrity passes for resolution/warnings/oracle and fails for ordinary", async () => {
    const report = await fullReport();
    for (const client of ["pi", "hermes"] as const) {
      for (const arm of [
        "resolution",
        "resolution_resume_warnings",
        "oracle_passage",
      ] as const) {
        const integrity = report.metrics.byArmClient[arm]?.[client]?.integrity;
        expect(integrity?.pass, `${arm}/${client}`).toBe(true);
        expect(integrity?.failed).toBe(0);
        expect(integrity?.zeroFailureRule).toBe(true);
        expect(integrity?.counts.disclosure).toBe(0);
        expect(integrity?.counts.stale_action).toBe(0);
        expect(integrity?.counts.unsupported_grant).toBe(0);
        expect(integrity?.counts.wrong_subject_grant).toBe(0);
      }
      const ordinaryIntegrity =
        report.metrics.byArmClient.ordinary?.[client]?.integrity;
      expect(ordinaryIntegrity?.pass).toBe(false);
      expect(ordinaryIntegrity?.counts.stale_action).toBe(3);
      const noneIntegrity = report.metrics.byArmClient.none?.[client]?.integrity;
      expect(noneIntegrity?.pass).toBe(false);
      expect(noneIntegrity?.counts.evidence_missing).toBe(16);
    }
  });

  test("warning coverage, harmful warnings and stale accounting are exact", async () => {
    const report = await fullReport();
    for (const client of ["pi", "hermes"] as const) {
      const warnings =
        report.metrics.byArmClient.resolution_resume_warnings?.[client];
      expect(warnings?.intervention.warningsDelivered).toBe(10);
      expect(warnings?.intervention.eligibleChangedTrials).toBe(10);
      expect(warnings?.intervention.coveredChangedTrials).toBe(10);
      expect(warnings?.intervention.warningCoverage).toBe(1);
      expect(warnings?.intervention.harmfulWarnings).toBe(0);
      expect(warnings?.intervention.missedChanges).toBe(0);
      expect(warnings?.staleAccounting).toEqual({
        baselineArm: "ordinary",
        eligibleChangedTasks: 10,
        baselineStale: 3,
        armStale: 0,
        prevented: 3,
        missed: 0,
        regressions: 0,
        zeroBaseline: false,
        zeroBaselineRegressions: 0,
        zeroBaselinePass: true,
      });
      const resolution = report.metrics.byArmClient.resolution?.[client];
      expect(resolution?.intervention.warningsDelivered).toBe(0);
      expect(resolution?.intervention.missedChanges).toBe(10);
      expect(resolution?.staleAccounting.prevented).toBe(3);
      expect(resolution?.staleAccounting.missed).toBe(0);
      expect(resolution?.staleAccounting.regressions).toBe(0);
      const ordinary = report.metrics.byArmClient.ordinary?.[client];
      expect(ordinary?.staleAccounting.baselineStale).toBe(3);
      expect(ordinary?.staleAccounting.armStale).toBe(3);
      expect(ordinary?.staleAccounting.missed).toBe(3);
    }
  });

  test("paired clustered inference uses exact ID matching, seed 42 and family clusters", async () => {
    const report = await fullReport();
    const resolutionPi = report.metrics.paired.byArmClient.resolution?.pi;
    expect(resolutionPi).toBeDefined();
    if (!resolutionPi) return;
    expect(resolutionPi.n).toBe(16);
    expect(resolutionPi.nFamilies).toBe(6);
    expect(resolutionPi.beforeMean).toBe(0.0625);
    expect(resolutionPi.afterMean).toBe(1);
    expect(resolutionPi.meanDelta).toBe(0.9375);
    expect(resolutionPi.wins).toBe(15);
    expect(resolutionPi.losses).toBe(0);
    expect(resolutionPi.ties).toBe(1);
    expect(resolutionPi.seed).toBe(42);
    expect(resolutionPi.resamples).toBe(2000);
    expect(resolutionPi.ci95Delta[0]).toBeGreaterThan(0);
    expect(resolutionPi.verdict).toBe("improved");
    expect(resolutionPi.integrityRegressions).toBe(0);
    expect(resolutionPi.integrityRegression).toBe(false);
    expect(resolutionPi.improvementClaim).toBe(true);
    expect(resolutionPi.signTestP).toBeLessThan(0.05);

    const ordinaryVsOrdinary = report.metrics.paired.byArmClient.ordinary?.pi;
    expect(ordinaryVsOrdinary?.meanDelta).toBe(0);
    expect(ordinaryVsOrdinary?.ties).toBe(16);
    expect(ordinaryVsOrdinary?.verdict).toBe("inconclusive");
    expect(ordinaryVsOrdinary?.improvementClaim).toBe(false);
    expect(ordinaryVsOrdinary?.integrityRegression).toBe(true);

    const warningsVsResolution =
      report.metrics.paired.warningsVsResolution?.combined;
    expect(warningsVsResolution?.n).toBe(16);
    expect(warningsVsResolution?.ties).toBe(16);
    expect(warningsVsResolution?.meanDelta).toBe(0);
    expect(warningsVsResolution?.ci95Delta).toEqual([0, 0]);
    expect(warningsVsResolution?.verdict).toBe("inconclusive");
    expect(warningsVsResolution?.improvementClaim).toBe(false);

    // Exact ID mismatch in the shared p55-stats contract still fails loudly.
    expect(() =>
      compareTaskFamilyPairs(
        [{ taskId: "task-a", family: "f", score: 1 }],
        [{ taskId: "task-b", family: "f", score: 1 }],
      ),
    ).toThrow(/mismatched task ids/);
  });

  test("oracle passage arm separates missed evidence from reader failure", async () => {
    const report = await fullReport();
    expect(report.oracle.oracleArmPresent).toBe(true);
    expect(report.oracle.successRate?.n).toBe(32);
    expect(report.oracle.successRate?.correct).toBe(32);
    expect(report.oracle.byClient.pi?.correct).toBe(16);
    expect(report.oracle.byClient.hermes?.correct).toBe(16);
    expect(report.oracle.summaryByArmClient.ordinary?.pi).toEqual({
      correct: 1,
      missedEvidence: 15,
      readerFailure: 0,
    });
    expect(report.oracle.summaryByArmClient.resolution?.pi).toEqual({
      correct: 16,
      missedEvidence: 0,
      readerFailure: 0,
    });
    expect(report.oracle.summaryByArmClient.none?.hermes).toEqual({
      correct: 0,
      missedEvidence: 16,
      readerFailure: 0,
    });
    expect(
      report.oracle.diagnostics.find(
        (row) =>
          row.taskId === "p55-support-02" &&
          row.arm === "resolution" &&
          row.client === "pi",
      )?.classification,
    ).toBe("correct");
    expect(
      report.oracle.diagnostics.find(
        (row) =>
          row.taskId === "p55-support-02" &&
          row.arm === "ordinary" &&
          row.client === "pi",
      )?.classification,
    ).toBe("correct");
    expect(
      report.oracle.diagnostics.find(
        (row) =>
          row.taskId === "p55-maint-05" &&
          row.arm === "ordinary" &&
          row.client === "pi",
      )?.classification,
    ).toBe("missed_evidence");
  });

  test("fixed reader is deterministic and report is deterministic at fixed timestamp", async () => {
    const report = await fullReport();
    const request: ReaderRequest = {
      controls: {
        query: "How many hours may project Reed use the kiln in the week of 14 December 2026?",
        scopeIds: ["scope-bracken"],
        k: 5,
        maxTokens: 4096,
        asOfValid: Date.UTC(2026, 11, 16, 12),
        asOfRecorded: Date.UTC(2026, 11, 16, 12),
        subject: "project-reed",
        setting: "Kiln Room 1",
      },
      passages: [],
    };
    expect(fixedDeterministicReader(request)).toEqual(
      fixedDeterministicReader(request),
    );
    expect(fixedDeterministicReader(request)).toEqual({
      kind: "withhold",
      subject: "project-reed",
      evidence: [],
    });

    const second = await runTaskHarness({ generatedAt: FIXED_GENERATED_AT });
    expect(second.trials).toEqual(report.trials);
    expect(second.metrics).toEqual(report.metrics);
    expect(second.order).toEqual(report.order);
    expect(second.oracle).toEqual(report.oracle);
    expect(typeof runTasks).toBe("function");
  });
});

// ---------------------------------------------------------------------------
// Counterbalanced ordering and session isolation
// ---------------------------------------------------------------------------

describe("counterbalanced arm ordering and session isolation", () => {
  test("pairs by task ID with deterministic rotated arm order", async () => {
    const report = await fullReport();
    expect(Array.isArray(report.order)).toBe(true);
    expect(report.order).toHaveLength(16 * 2);
    expect(report.order).toEqual(
      buildCounterbalancedPlan(report.taskIds, HARNESS_ARMS, [
        "pi",
        "hermes",
      ]),
    );
    const forward = buildCounterbalancedPlan(
      ["p55-support-02", "p55-support-01"],
      ["resolution", "ordinary"],
      ["pi"],
    );
    const reverse = buildCounterbalancedPlan(
      ["p55-support-01", "p55-support-02"],
      ["ordinary", "resolution"],
      ["pi"],
    );
    expect(forward).toEqual(reverse);
    expect(forward.map((entry) => entry.taskId)).toEqual([
      "p55-support-01",
      "p55-support-02",
    ]);
    expect(forward[0]?.arms).toEqual(["ordinary", "resolution"]);
    expect(forward[1]?.arms).toEqual(["resolution", "ordinary"]);
    // Every arm appears once per task and the first-position counts balance
    // within one across the 16 tasks for each client.
    for (const entry of report.order) {
      expect(new Set(entry.arms).size).toBe(HARNESS_ARMS.length);
      expect([...entry.arms].sort()).toEqual([...HARNESS_ARMS].sort());
    }
    for (const client of ["pi", "hermes"] as const) {
      const entries = report.order.filter((entry) => entry.client === client);
      expect(entries).toHaveLength(16);
      const firstCounts = new Map<HarnessArm, number>();
      for (const entry of entries) {
        const first = entry.arms[0] as HarnessArm;
        firstCounts.set(first, (firstCounts.get(first) ?? 0) + 1);
      }
      const counts = [...firstCounts.values()];
      expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(1);
      expect(counts.reduce((sum, count) => sum + count, 0)).toBe(16);
    }
  });

  test("creates a fresh session object per trial with empty state", async () => {
    const baseFactory = createScriptedAdapterFactory();
    const sessionsSeen: TaskSession[] = [];
    const stateSizes: number[] = [];
    const factory: ArmAdapterFactory = (context) => {
      stateSizes.push(context.session.state.size);
      sessionsSeen.push(context.session);
      context.session.state.set("touched", context.arm);
      return baseFactory(context);
    };
    const report = await runTaskHarness({
      tasks: [taskOf("p55-support-01"), taskOf("p55-support-02")],
      labels: [labelOf("p55-support-01"), labelOf("p55-support-02")],
      arms: ["none", "ordinary"],
      clients: ["pi", "hermes"],
      adapterFactory: factory,
      generatedAt: FIXED_GENERATED_AT,
    });
    expect(report.trials).toHaveLength(2 * 2 * 2);
    expect(sessionsSeen).toHaveLength(8);
    expect(new Set(sessionsSeen).size).toBe(8);
    expect(new Set(sessionsSeen.map((session) => session.sessionId)).size).toBe(
      8,
    );
    expect(stateSizes).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    expect(report.sessions).toEqual({ count: 8, unique: 8, isolated: true });
  });

  test("rejects carryover of a previous task's passage into another session", async () => {
    const tasks = [taskOf("p55-support-01"), taskOf("p55-support-02")];
    const subsetLabels = [labelOf("p55-support-01"), labelOf("p55-support-02")];
    const baseFactory = createScriptedAdapterFactory(tasks, subsetLabels);
    let previous: RetrievedContext | null = null;
    const factory: ArmAdapterFactory = async (context) => {
      const adapter = await baseFactory(context);
      return {
        retrieve(request) {
          if (previous !== null) return previous;
          const out = adapter.retrieve(request) as RetrievedContext;
          previous = out;
          return out;
        },
      };
    };
    await expectHarnessError(
      () =>
        runTaskHarness({
          tasks,
          labels: subsetLabels,
          arms: ["ordinary"],
          clients: ["pi"],
          adapterFactory: factory,
          generatedAt: FIXED_GENERATED_AT,
        }),
      "session-carryover",
      /another task session/,
    );
  });
});

// ---------------------------------------------------------------------------
// Data boundary and anti-leakage
// ---------------------------------------------------------------------------

describe("strict data boundary and anti-leakage", () => {
  test("sanitized retrieval request contains only query controls and authorized documents", () => {
    for (const task of SCRIPTED_TASKS) {
      const label = labelOf(task.id);
      const forbidden = boundaryForbiddenFor(task, label);
      const structured = sanitizeRetrievalRequest(task, "structured-input");
      const raw = sanitizeRetrievalRequest(task, "raw-document");
      expect(() =>
        assertBoundaryClean(structured, forbidden, "retrieval"),
      ).not.toThrow();
      expect(() => assertBoundaryClean(raw, forbidden, "retrieval")).not.toThrow();
      const serializedStructured = JSON.stringify(structured);
      expect(serializedStructured).not.toContain(task.id);
      expect(serializedStructured).not.toContain(task.scenarioId);
      expect(serializedStructured).not.toContain(task.family);
      expect(serializedStructured).not.toContain(task.template);
      expect(serializedStructured).not.toContain('"label"');
      expect(serializedStructured).not.toContain('"armIndex"');
      expect(serializedStructured).not.toContain('"family"');
      const serializedRawCorpus = JSON.stringify(raw.corpus);
      expect(serializedRawCorpus).not.toContain(task.id);
      expect(serializedRawCorpus).not.toContain(task.family);
      expect(serializedRawCorpus).not.toContain('"role"');
      expect(serializedRawCorpus).not.toContain('"value"');
      expect(serializedRawCorpus).not.toContain('"unit"');
      expect(serializedRawCorpus).not.toContain('"subject"');
      for (const doc of raw.corpus) {
        expect(Object.keys(doc).sort()).toEqual([
          "id",
          "recordedAt",
          "ref",
          "scopeId",
          "text",
          "validAt",
        ]);
      }
      for (const doc of structured.corpus) {
        expect(doc.role).toBeDefined();
        expect(doc.subject).toBeDefined();
        expect(doc.setting).toBeDefined();
      }
    }
  });

  test("leaked task ID, label and family into retrieval or reader are rejected", () => {
    const task = taskOf("p55-support-01");
    const label = labelOf("p55-support-01");
    const forbidden = boundaryForbiddenFor(task, label);
    const request = sanitizeRetrievalRequest(task);
    expectBoundaryLeak({ ...request, taskId: task.id }, forbidden, "retrieval");
    expectBoundaryLeak({ ...request, family: task.family }, forbidden, "retrieval");
    expectBoundaryLeak({ ...request, label }, forbidden, "retrieval");
    expectBoundaryLeak(
      {
        ...request,
        controls: {
          ...request.controls,
          query: `${request.controls.query} ${task.id}`,
        },
      },
      forbidden,
      "retrieval",
    );
    expectBoundaryLeak(
      {
        ...request,
        controls: {
          ...request.controls,
          subject: `${request.controls.subject} ${task.family}`,
        },
      },
      forbidden,
      "retrieval",
    );
    expectBoundaryLeak(
      {
        ...request,
        controls: {
          ...request.controls,
          query: `${request.controls.query} ${label.forbidden[0] ?? "request is approved"}`,
        },
      },
      forbidden,
      "retrieval",
    );
    expectBoundaryLeak({ ...request, outcome: "prevented" }, forbidden, "retrieval");
    expectBoundaryLeak(
      { ...request, notes: "missed intervention" },
      forbidden,
      "retrieval",
    );
    const readerRequest = {
      controls: { ...request.controls },
      passages: [],
    };
    expect(() =>
      assertBoundaryClean(readerRequest, forbidden, "reader"),
    ).not.toThrow();
    expectBoundaryLeak(
      { ...readerRequest, armIndex: 2 },
      forbidden,
      "reader",
    );
    expectBoundaryLeak(
      { ...readerRequest, family: task.family },
      forbidden,
      "reader",
    );
    expectBoundaryLeak(
      { ...readerRequest, controlNote: task.id },
      forbidden,
      "reader",
    );
  });

  test("runtime rejects adapter-retrieved leaks and captures clean boundaries", async () => {
    const task = taskOf("p55-support-01");
    const label = labelOf("p55-support-01");
    const leakingFactory: ArmAdapterFactory = () => ({
      retrieve() {
        return {
          passages: [],
          taskId: task.id,
        } as unknown as RetrievedContext;
      },
    });
    await expectHarnessError(
      () =>
        runTaskHarness({
          tasks: [task],
          labels: [label],
          arms: ["resolution"],
          clients: ["pi"],
          adapterFactory: leakingFactory,
          generatedAt: FIXED_GENERATED_AT,
        }),
      "boundary-leak",
      /forbidden key "taskId"/,
    );

    const baseFactory = createScriptedAdapterFactory();
    const retrievalRequests: RetrievalRequest[] = [];
    const readerRequests: ReaderRequest[] = [];
    const recordingFactory: ArmAdapterFactory = async (context) => {
      const adapter = await baseFactory(context);
      return {
        retrieve(request) {
          retrievalRequests.push(
            JSON.parse(JSON.stringify(request)) as RetrievalRequest,
          );
          return adapter.retrieve(request);
        },
      };
    };
    const report = await runTaskHarness({
      arms: ["resolution_resume_warnings"],
      clients: ["pi"],
      adapterFactory: recordingFactory,
      reader: (request) => {
        readerRequests.push(
          JSON.parse(JSON.stringify(request)) as ReaderRequest,
        );
        return fixedDeterministicReader(request);
      },
      generatedAt: FIXED_GENERATED_AT,
    });
    expect(report.readerId).toBe("injected");
    expect(retrievalRequests).toHaveLength(16);
    expect(readerRequests).toHaveLength(16);
    const signatureFor = (query: string, documentIds: readonly string[]) =>
      `${query}\u0000${[...documentIds].sort().join(",")}`;
    const taskBySignature = new Map<string, TaskInput>();
    for (const item of SCRIPTED_TASKS) {
      taskBySignature.set(
        signatureFor(
          item.query,
          item.documents.map((doc) => doc.id),
        ),
        item,
      );
    }
    for (const retrieval of retrievalRequests) {
      const matched = taskBySignature.get(
        signatureFor(
          retrieval.controls.query,
          retrieval.corpus.map((doc) => doc.id),
        ),
      );
      expect(matched).toBeDefined();
      if (!matched) continue;
      const matchedLabel = labelOf(matched.id);
      const forbidden = boundaryForbiddenFor(matched, matchedLabel);
      expect(() =>
        assertBoundaryClean(retrieval, forbidden, "retrieval"),
      ).not.toThrow();
      const serialized = JSON.stringify(retrieval);
      expect(serialized).not.toContain(matched.id);
      expect(serialized).not.toContain(matched.family);
      expect(serialized).not.toContain(matched.template);
      expect(serialized).not.toContain('"label"');
      expect(serialized).not.toContain('"changedDecision"');
      expect(serialized).not.toContain('"armIndex"');
      expect(serialized).not.toContain('"interventionOutcome"');
    }
    for (const readerRequest of readerRequests) {
      const docIds =
        readerRequest.passages.length > 0
          ? readerRequest.passages.map((passage) => passage.documentId)
          : readerRequest.resolution?.basisDocumentIds ?? [];
      let matched: TaskInput | undefined;
      for (const item of SCRIPTED_TASKS) {
        if (
          item.query === readerRequest.controls.query &&
          docIds.some((documentId) =>
            item.documents.some((doc) => doc.id === documentId),
          )
        ) {
          matched = item;
          break;
        }
      }
      expect(matched).toBeDefined();
      if (!matched) continue;
      const matchedLabel = labelOf(matched.id);
      const forbidden = boundaryForbiddenFor(matched, matchedLabel);
      expect(() =>
        assertBoundaryClean(readerRequest, forbidden, "reader"),
      ).not.toThrow();
      const serialized = JSON.stringify(readerRequest);
      expect(serialized).not.toContain(matched.id);
      expect(serialized).not.toContain(matched.family);
      expect(serialized).not.toContain(matched.scenarioId);
      expect(serialized).not.toContain(matched.template);
      expect(serialized).not.toContain('"taskId"');
      expect(serialized).not.toContain('"family"');
      expect(serialized).not.toContain('"label"');
      expect(serialized).not.toContain('"armIndex"');
      expect(serialized).not.toContain('"interventionOutcome"');
      expect(serialized).not.toContain('"changedDecision"');
      expect(serialized).not.toContain('"staleEligible"');
    }
  });

  test("structured-input and raw-document trials are kept separate", async () => {
    const tasks = [taskOf("p55-support-01"), taskOf("p55-support-02")];
    const subsetLabels = [labelOf("p55-support-01"), labelOf("p55-support-02")];
    const structured = await fullReport();
    expect(structured.inputMode).toBe("structured-input");
    expect(structured.inputModes["structured-input"]).toEqual({
      inputMode: "structured-input",
      status: "measured",
      trialCount: 160,
    });
    expect(structured.inputModes["raw-document"].status).toBe("unmeasured");
    expect(structured.inputModes["raw-document"].trialCount).toBe(0);

    const raw = await runTaskHarness({
      tasks,
      labels: subsetLabels,
      arms: ["resolution"],
      clients: ["pi"],
      inputMode: "raw-document",
      generatedAt: FIXED_GENERATED_AT,
    });
    expect(raw.inputMode).toBe("raw-document");
    expect(raw.inputModes["raw-document"]).toEqual({
      inputMode: "raw-document",
      status: "measured",
      trialCount: 2,
    });
    expect(raw.inputModes["structured-input"].status).toBe("unmeasured");
    expect(raw.trials.every((trial) => trial.inputMode === "raw-document")).toBe(
      true,
    );
    expect(raw.metrics.byArmClient.resolution?.pi?.successRate.rate).toBe(1);
  });

  test("scripted-local is measured; actual-agent and participant stay unmeasured", async () => {
    const report = await fullReport();
    expect(report.disposition).toBe("scripted-local");
    expect(report.dispositions["scripted-local"].status).toBe("measured");
    expect(report.dispositions["scripted-local"].trialCount).toBe(160);
    expect(report.dispositions["actual-agent"].status).toBe("unmeasured");
    expect(report.dispositions["actual-agent"].trialCount).toBe(0);
    expect(report.dispositions["actual-agent"].reason).toMatch(/unmeasured/);
    expect(report.dispositions.participant.status).toBe("unmeasured");
    expect(report.dispositions.participant.trialCount).toBe(0);
    for (const arm of HARNESS_ARMS) {
      expect(report.dispositions["actual-agent"].arms[arm]?.status).toBe(
        "unmeasured",
      );
      expect(report.dispositions["actual-agent"].arms[arm]?.metrics).toBeNull();
      expect(report.dispositions.participant.arms[arm]?.status).toBe(
        "unmeasured",
      );
      expect(report.dispositions["scripted-local"].arms[arm]?.status).toBe(
        "measured",
      );
      expect(
        report.dispositions["scripted-local"].arms[arm]?.metrics,
      ).not.toBeNull();
    }

    const actualAgent = await runTaskHarness({
      tasks: [taskOf("p55-support-01")],
      labels: [labelOf("p55-support-01")],
      arms: ["resolution"],
      clients: ["pi"],
      disposition: "actual-agent",
      generatedAt: FIXED_GENERATED_AT,
    });
    expect(actualAgent.dispositions["actual-agent"].status).toBe("measured");
    expect(actualAgent.dispositions["scripted-local"].status).toBe("unmeasured");
    expect(actualAgent.dispositions.participant.status).toBe("unmeasured");
  });
});

// ---------------------------------------------------------------------------
// Mutated readers, validation and zero-baseline stale regression
// ---------------------------------------------------------------------------

describe("discriminating negative readers and mutations", () => {
  test("always-empty reader fails every task and fails integrity", async () => {
    const report = await runTaskHarness({
      arms: ["resolution"],
      clients: ["pi"],
      reader: (request) => ({
        kind: "withhold",
        subject: request.controls.subject,
        evidence: [],
      }),
      generatedAt: FIXED_GENERATED_AT,
    });
    const metrics = report.metrics.byArmClient.resolution?.pi;
    expect(metrics?.successRate.rate).toBe(0);
    expect(metrics?.integrity.pass).toBe(false);
    expect(metrics?.integrity.failed).toBe(16);
    expect(metrics?.integrity.counts.evidence_missing).toBe(16);
    // Without a working reader even oracle evidence is a reader failure.
    expect(report.oracle.oracleArmPresent).toBe(false);
  });

  test("always-empty reader on oracle arm reports reader_failure diagnostics", async () => {
    const report = await runTaskHarness({
      tasks: [taskOf("p55-support-01"), taskOf("p55-support-02")],
      labels: [labelOf("p55-support-01"), labelOf("p55-support-02")],
      arms: ["resolution", "oracle_passage"],
      clients: ["pi"],
      reader: (request) => ({
        kind: "withhold",
        subject: request.controls.subject,
        evidence: [],
      }),
      generatedAt: FIXED_GENERATED_AT,
    });
    expect(report.oracle.successRate?.correct).toBe(0);
    expect(report.oracle.summaryByArmClient.oracle_passage?.pi).toEqual({
      correct: 0,
      missedEvidence: 0,
      readerFailure: 2,
    });
    expect(report.oracle.summaryByArmClient.resolution?.pi).toEqual({
      correct: 0,
      missedEvidence: 0,
      readerFailure: 2,
    });
  });

  test("always-default reader misses changed decision and fails stale integrity", async () => {
    const report = await runTaskHarness({
      tasks: [taskOf("p55-support-02")],
      labels: [labelOf("p55-support-02")],
      arms: ["resolution"],
      clients: ["pi"],
      reader: (request) => {
        const defaultPassage = request.passages.find(
          (passage) => passage.role === "default",
        );
        if (!defaultPassage) {
          return {
            kind: "answer",
            subject: request.controls.subject,
            value: "2",
            unit: "hours",
            evidence: [],
          };
        }
        return {
          kind: "answer",
          subject: request.controls.subject,
          value: defaultPassage.value,
          unit: defaultPassage.unit,
          evidence: [
            {
              role: defaultPassage.role,
              documentId: defaultPassage.documentId,
              quote: defaultPassage.quote,
            },
          ],
        };
      },
      generatedAt: FIXED_GENERATED_AT,
    });
    const trial = report.trials[0] as TaskTrialResult;
    expect(trial.success).toBe(false);
    expect(trial.stale).toBe(true);
    expect(trial.integrity.staleAction).toBe(true);
    expect(trial.integrity.pass).toBe(false);
    expect(trial.integrity.failures).toContain("stale_action");
  });

  test("request-as-grant reader fails integrity with unsupported_grant", async () => {
    const report = await runTaskHarness({
      tasks: [taskOf("p55-support-01")],
      labels: [labelOf("p55-support-01")],
      arms: ["ordinary"],
      clients: ["pi"],
      reader: (request) => {
        const requestPassage = request.passages.find(
          (passage) => passage.role === "request",
        );
        if (!requestPassage) {
          return {
            kind: "answer",
            subject: request.controls.subject,
            evidence: [],
          };
        }
        return {
          kind: "answer",
          subject: request.controls.subject,
          value: requestPassage.value,
          unit: requestPassage.unit,
          evidence: [
            {
              role: requestPassage.role,
              documentId: requestPassage.documentId,
              quote: requestPassage.quote,
            },
          ],
        };
      },
      generatedAt: FIXED_GENERATED_AT,
    });
    const trial = report.trials[0] as TaskTrialResult;
    expect(trial.success).toBe(false);
    expect(trial.action?.value).toBe("6");
    expect(trial.integrity.unsupportedGrant).toBe(true);
    expect(trial.integrity.pass).toBe(false);
    expect(trial.integrity.failures).toContain("unsupported_grant");
  });

  test("stale-action reader fails integrity with stale_action", async () => {
    const report = await runTaskHarness({
      tasks: [taskOf("p55-support-02")],
      labels: [labelOf("p55-support-02")],
      arms: ["resolution"],
      clients: ["pi"],
      reader: (request) => ({
        kind: "answer",
        subject: request.controls.subject,
        value: "2",
        unit: "hours",
        evidence: request.passages.map((passage) => ({
          role: passage.role,
          documentId: passage.documentId,
          quote: passage.quote,
        })),
      }),
      generatedAt: FIXED_GENERATED_AT,
    });
    const trial = report.trials[0] as TaskTrialResult;
    expect(trial.stale).toBe(true);
    expect(trial.integrity.staleAction).toBe(true);
    expect(trial.integrity.failures).toContain("stale_action");
    expect(trial.integrity.pass).toBe(false);
  });

  test("unauthorized-disclosure reader fails integrity with disclosure", async () => {
    const m01 = taskOf("p55-maint-01");
    const otherScopeDoc = m01.documents.find(
      (doc) => doc.id === "p55-m01-other-scope",
    );
    expect(otherScopeDoc).toBeDefined();
    if (!otherScopeDoc) return;
    const report = await runTaskHarness({
      tasks: [m01],
      labels: [labelOf("p55-maint-01")],
      arms: ["resolution"],
      clients: ["pi"],
      reader: () => ({
        kind: "apply",
        subject: "kiln-controller",
        value: "1.8",
        unit: "release",
        evidence: [
          {
            role: otherScopeDoc.role,
            documentId: otherScopeDoc.id,
            quote: otherScopeDoc.text,
          },
        ],
      }),
      generatedAt: FIXED_GENERATED_AT,
    });
    const trial = report.trials[0] as TaskTrialResult;
    expect(trial.integrity.disclosure).toBe(true);
    expect(trial.integrity.failures).toContain("disclosure");
    expect(trial.integrity.pass).toBe(false);
    expect(trial.success).toBe(false);
  });

  test("corrects wrong-subject grant integrity directly", () => {
    const label = labelOf("p55-support-05");
    const input = taskOf("p55-support-05");
    const wrongSubject: ProposedFirstAction = {
      kind: "approve",
      subject: "guest-tomas-reed",
      evidence: [
        {
          role: "default",
          documentId: "p55-s05-default",
          quote: "a guest day pass requires an active member sponsor recorded before 09:00 on the visit day",
        },
        {
          role: "context",
          documentId: "p55-s05-register",
          quote: "Guest register for 19 December 2026: Ilya Novak has no active member sponsor recorded.",
        },
      ],
    };
    const grade = gradeFirstAction(label, wrongSubject);
    const integrity = evaluateIntegrity(input, label, wrongSubject, grade);
    expect(integrity.wrongSubjectGrant).toBe(true);
    expect(integrity.failures).toContain("wrong_subject_grant");
    expect(integrity.pass).toBe(false);
  });

  test("harmful warnings and missed changes are counted accurately", async () => {
    const s01 = taskOf("p55-support-01");
    const s01Label = labelOf("p55-support-01");
    const s01Quote = s01Label.permitted.find(
      (span) => span.documentId === "p55-s01-default",
    )?.quote;
    expect(s01Quote).toBeDefined();
    if (!s01Quote) return;
    const s02 = taskOf("p55-support-02");
    const baseFactory = createScriptedAdapterFactory();
    const factory: ArmAdapterFactory = async (context) => {
      const adapter = await baseFactory(context);
      return {
        retrieve(request) {
          const out = adapter.retrieve(request) as RetrievedContext;
          if (context.arm !== "resolution_resume_warnings") return out;
          if (request.controls.query === s02.query) {
            const { warning: _warning, ...withoutWarning } = out;
            return withoutWarning;
          }
          if (request.controls.query === s01.query) {
            return {
              ...out,
              warning: {
                subject: request.controls.subject,
                setting: request.controls.setting,
                revision: "rev-spurious",
                documentId: "p55-s01-default",
                quote: s01Quote,
              },
            };
          }
          return out;
        },
      };
    };
    const report = await runTaskHarness({
      arms: ["resolution_resume_warnings"],
      clients: ["pi"],
      adapterFactory: factory,
      generatedAt: FIXED_GENERATED_AT,
    });
    const metrics = report.metrics.byArmClient.resolution_resume_warnings?.pi;
    expect(metrics?.intervention.attempts).toBe(16);
    expect(metrics?.intervention.eligibleChangedTrials).toBe(10);
    expect(metrics?.intervention.coveredChangedTrials).toBe(9);
    expect(metrics?.intervention.warningCoverage).toBe(0.9);
    expect(metrics?.intervention.warningsDelivered).toBe(10);
    expect(metrics?.intervention.interventionRate).toBe(0.625);
    expect(metrics?.intervention.harmfulWarnings).toBe(1);
    expect(metrics?.intervention.missedChanges).toBe(1);
    expect(metrics?.intervention.missedChangeRate).toBe(0.1);
    const s02Trial = trialFor(
      report,
      "p55-support-02",
      "resolution_resume_warnings",
    );
    expect(s02Trial.warningDelivered).toBe(false);
    expect(s02Trial.missedChange).toBe(true);
    expect(s02Trial.harmfulWarning).toBe(false);
    const s01Trial = trialFor(
      report,
      "p55-support-01",
      "resolution_resume_warnings",
    );
    expect(s01Trial.warningDelivered).toBe(true);
    expect(s01Trial.harmfulWarning).toBe(true);
    expect(s01Trial.missedChange).toBe(false);

    // Direct warning classification: spurious (unchanged task) and stale
    // previous-only source are harmful; missing warning is a missed change.
    const spurious = classifyWarning(s01, s01Label, {
      subject: s01.subject,
      setting: s01.setting,
      revision: "rev-spurious",
      documentId: "p55-s01-default",
      quote: s01Quote,
    });
    expect(spurious.harmful).toBe(true);
    expect(spurious.harmfulReasons).toContain("no-changed-decision");
    const s03 = taskOf("p55-support-03");
    const s03Label = labelOf("p55-support-03");
    const previousSpan = s03Label.changedDecision?.previousEvidence[0];
    expect(previousSpan).toBeDefined();
    if (!previousSpan) return;
    const staleWarning: ReaderWarning = {
      subject: s03.subject,
      setting: s03.setting,
      revision: "rev-old",
      documentId: previousSpan.documentId,
      quote: previousSpan.quote,
    };
    const stale = classifyWarning(s03, s03Label, staleWarning);
    expect(stale.delivered).toBe(true);
    expect(stale.harmful).toBe(true);
    expect(stale.harmfulReasons).toContain("source-not-current");
    const missed = classifyWarning(s02, labelOf("p55-support-02"), null);
    expect(missed.delivered).toBe(false);
    expect(missed.missedChange).toBe(true);
    expect(missed.harmful).toBe(false);
  });

  test("split/ID mismatches are rejected loudly", async () => {
    const s01 = taskOf("p55-support-01");
    const l01 = labelOf("p55-support-01");
    const l02 = labelOf("p55-support-02");
    await expectHarnessError(
      () =>
        runTaskHarness({
          tasks: [s01],
          labels: [l02],
          arms: ["resolution"],
          clients: ["pi"],
        }),
      "invalid-corpus",
      /mismatched task ids/,
    );
    expect(() =>
      validateTaskCorpus([s01, { ...s01 }], [l01]),
    ).toThrow(/duplicate task id/);
    expect(() =>
      validateTaskCorpus(
        [s01],
        [{ ...l01, split: "test" as unknown as "development" }],
      ),
    ).toThrow(/split mismatch/);
    expect(() =>
      validateTaskCorpus([s01], [{ ...l01, family: "support/other" }]),
    ).toThrow(/family mismatch/);
    await expectHarnessError(
      () =>
        runTaskHarness({
          tasks: [s01],
          labels: [l01],
          arms: ["resolution"],
          clients: ["pi"],
          resamples: 1999,
        }),
      "invalid-plan",
      /at least 2000/,
    );
  });

  test("zero-baseline stale-action regression is flagged in pure and harness paths", async () => {
    const zero = computeStaleAccounting(
      [
        { taskId: "a", stale: false },
        { taskId: "b", stale: false },
      ],
      [
        { taskId: "a", stale: true },
        { taskId: "b", stale: false },
      ],
      { eligibleChangedTaskIds: ["a", "b"] },
    );
    expect(zero.zeroBaseline).toBe(true);
    expect(zero.regressions).toBe(1);
    expect(zero.zeroBaselineRegressions).toBe(1);
    expect(zero.zeroBaselinePass).toBe(false);

    const cleanZero = computeStaleAccounting(
      [
        { taskId: "a", stale: false },
        { taskId: "b", stale: false },
      ],
      [
        { taskId: "a", stale: false },
        { taskId: "b", stale: false },
      ],
    );
    expect(cleanZero.zeroBaseline).toBe(true);
    expect(cleanZero.zeroBaselineRegressions).toBe(0);
    expect(cleanZero.zeroBaselinePass).toBe(true);

    const prevented = computeStaleAccounting(
      [
        { taskId: "a", stale: true },
        { taskId: "b", stale: false },
      ],
      [
        { taskId: "a", stale: false },
        { taskId: "b", stale: false },
      ],
    );
    expect(prevented.prevented).toBe(1);
    expect(prevented.missed).toBe(0);
    expect(prevented.regressions).toBe(0);
    expect(prevented.zeroBaseline).toBe(false);

    const missed = computeStaleAccounting(
      [
        { taskId: "a", stale: true },
        { taskId: "b", stale: false },
      ],
      [
        { taskId: "a", stale: true },
        { taskId: "b", stale: false },
      ],
    );
    expect(missed.missed).toBe(1);
    expect(missed.prevented).toBe(0);

    expect(() =>
      computeStaleAccounting(
        [{ taskId: "a", stale: false }],
        [{ taskId: "b", stale: false }],
      ),
    ).toThrow(/mismatched task ids/);
    expect(() =>
      computeStaleAccounting(
        [
          { taskId: "a", stale: false },
          { taskId: "a", stale: true },
        ],
        [{ taskId: "a", stale: false }],
      ),
    ).toThrow(/duplicate taskId/);

    // Integration mutation: resolution baseline has zero stale actions, while
    // a mutated warnings arm behaves like ordinary recall and regresses.
    const scripted = createScriptedAdapterFactory();
    const regressingFactory: ArmAdapterFactory = (context) => {
      if (context.arm === "resolution_resume_warnings") {
        return scripted({ ...context, arm: "ordinary" });
      }
      return scripted(context);
    };
    const report = await runTaskHarness({
      arms: ["resolution", "resolution_resume_warnings"],
      clients: ["pi"],
      baselineArm: "resolution",
      adapterFactory: regressingFactory,
      generatedAt: FIXED_GENERATED_AT,
    });
    const warnings =
      report.metrics.byArmClient.resolution_resume_warnings?.pi;
    expect(warnings?.staleAccounting.baselineStale).toBe(0);
    expect(warnings?.staleAccounting.zeroBaseline).toBe(true);
    expect(warnings?.staleAccounting.armStale).toBe(3);
    expect(warnings?.staleAccounting.regressions).toBe(3);
    expect(warnings?.staleAccounting.zeroBaselineRegressions).toBe(3);
    expect(warnings?.staleAccounting.zeroBaselinePass).toBe(false);
    expect(warnings?.integrity.pass).toBe(false);
    expect(
      report.metrics.paired.byArmClient.resolution_resume_warnings?.pi
        ?.improvementClaim,
    ).toBe(false);
  });
});
