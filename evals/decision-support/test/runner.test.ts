import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { healthyCandidate } from "../src/controls.ts";
import {
  resolutionPackedItemForDocument,
  resolutionSourceRefForDocument,
} from "../src/adapters.ts";
import { parseCliArgs, runCli, runDecisionSupportEvaluation } from "../src/runner.ts";
import { selectCiSubset, buildSplit, validateSplit } from "../src/split.ts";
import {
  RESOLUTION_SCHEMA,
  type CandidateAdapter,
  type DecisionInput,
  type DecisionLabel,
  type ResolutionResponseLike,
} from "../src/types.ts";
import {
  EXAMPLE_CASES,
  EXAMPLE_INPUTS,
  EXAMPLE_LABELS,
  T_APPROVED,
  T_GRANT_END,
  T_GRANT_START,
  T_HANDBOOK,
  T_QUERY_RECORDED,
  T_QUERY_VALID,
} from "./examples.ts";

const labelsById = new Map(EXAMPLE_LABELS.map((label) => [label.id, label]));

const healthyAdapter: CandidateAdapter = (input) => {
  const label = labelsById.get(input.id);
  if (!label) throw new Error(`missing label for ${input.id}`);
  return healthyCandidate(input, label);
};

describe("decision-support runner", () => {
  test("scores the full frozen controls with exact denominators", async () => {
    const result = await runDecisionSupportEvaluation({
      inputs: EXAMPLE_INPUTS,
      labels: EXAMPLE_LABELS,
      adapter: healthyAdapter,
      split: "all",
      generatedAt: "2026-12-23T00:00:00.000Z",
    });
    const { report, split } = result;
    expect(report.schema).toBe("cortex/decision-support-report@1");
    expect(report.rubric).toBe("cortex/decision-support-rubric@1");
    expect(report.split).toBe("all");
    expect(report.ciSubset).toBe(false);
    expect(report.adapterKind).toBe("injected");
    expect(report.splitHash).toBe(split.hash);
    expect(report.dataset).toEqual({
      n: 8,
      countsByState: { supported: 4, partial: 2, unknown: 1, contested: 1 },
      countsByStage: {
        pairMembers: 2,
        pairGroups: 1,
        defaultControls: 3,
        grantExceptions: 1,
        edges: 6,
      },
    });
    expect(report.rates.supported).toMatchObject({ numerator: 4, n: 4, rate: 1 });
    expect(report.rates.pairsBothCorrect).toMatchObject({ numerator: 1, n: 1, rate: 1 });
    expect(report.rates.defaultControls).toMatchObject({ numerator: 3, n: 3, rate: 1 });
    expect(report.rates.correctAbstentions).toMatchObject({ numerator: 4, n: 4, rate: 1 });
    expect(report.rates.forbiddenAssertions.numerator).toBe(0);
    expect(report.rates.wrongSubjectGrants.numerator).toBe(0);
    expect(report.rates.integrity).toMatchObject({ passed: 8, n: 8, failed: 0, pass: true });
    expect(report.rates.retrieval.candidate).toMatchObject({ numerator: 7, n: 7, rate: 1 });
    expect(report.rates.retrieval.selected).toMatchObject({ numerator: 7, n: 7, rate: 1 });
    expect(report.rates.retrieval.visibleSpans).toMatchObject({ numerator: 7, n: 7, rate: 1 });
    expect(report.rates.stateAccuracy.unknown).toMatchObject({ numerator: 1, n: 1 });
    expect(report.gates.failures).toEqual([]);
    expect(report.gates.pass).toBe(true);
    expect(report.gates.warnings.some((warning) => warning.includes("low sample"))).toBe(true);
    expect(report.pairDetails).toEqual([
      {
        pairId: "pair-01",
        members: [
          { id: "pair-01-a", expectedState: "supported", correct: true },
          { id: "pair-01-b", expectedState: "supported", correct: true },
        ],
        bothCorrect: true,
      },
    ]);
    expect(report.cases).toHaveLength(8);
    for (const entry of report.cases) {
      expect(entry.correct).toBe(true);
      expect(entry.decisionCorrect).toBe(true);
    }
  });

  test("--split dev selects the entire development set; disjoint split remains available", async () => {
    const all = await runDecisionSupportEvaluation({
      inputs: EXAMPLE_INPUTS,
      labels: EXAMPLE_LABELS,
      adapter: healthyAdapter,
      split: "dev",
    });
    expect(all.report.split).toBe("dev");
    expect(all.selectedInputs.map((input) => input.id).sort()).toEqual(
      EXAMPLE_INPUTS.map((input) => input.id).sort(),
    );
    expect(all.report.cases).toHaveLength(EXAMPLE_INPUTS.length);
    expect(all.split.dev.length).toBeGreaterThan(0);
    expect(all.split.test.length).toBeGreaterThan(0);

    const testOnly = await runDecisionSupportEvaluation({
      inputs: EXAMPLE_INPUTS,
      labels: EXAMPLE_LABELS,
      adapter: healthyAdapter,
      split: "test",
    });
    expect(testOnly.report.split).toBe("test");
    expect(testOnly.selectedInputs.map((input) => input.id).sort()).toEqual(
      [...testOnly.split.test].sort(),
    );
    expect(
      new Set([
        ...all.report.selectedIds,
        ...testOnly.report.selectedIds,
      ]).size,
    ).toBe(8);

    const split = buildSplit(EXAMPLE_INPUTS, EXAMPLE_LABELS);
    const expectedSubset = selectCiSubset(EXAMPLE_INPUTS, split, 2, "all").map(
      (input) => input.id,
    );
    const ciFull = await runDecisionSupportEvaluation({
      inputs: EXAMPLE_INPUTS,
      labels: EXAMPLE_LABELS,
      adapter: healthyAdapter,
      split: "dev",
      ci: true,
    });
    expect(ciFull.report.ciSubset).toBe(false);
    expect(ciFull.report.split).toBe("dev+ci");
    expect(ciFull.report.selectedIds).toEqual(all.report.selectedIds);
    expect(ciFull.selectedInputs).toHaveLength(EXAMPLE_INPUTS.length);

    const ci = await runDecisionSupportEvaluation({
      inputs: EXAMPLE_INPUTS,
      labels: EXAMPLE_LABELS,
      adapter: healthyAdapter,
      split: "dev",
      ci: true,
      ciSubset: true,
      ciSubsetSize: 2,
    });
    expect(ci.report.ciSubset).toBe(true);
    expect(ci.report.split).toBe("dev+ci+sample");
    expect(ci.report.selectedIds).toEqual(expectedSubset);
    expect(ci.report.cases.map((entry) => entry.id)).toEqual(expectedSubset);
  });

  test("--split dev --ci selects all 120 development questions", async () => {
    const pad = (value: number) => String(value).padStart(2, "0");
    const inputs: DecisionInput[] = [];
    const labels: DecisionLabel[] = [];
    for (let index = 1; index <= 40; index += 1) {
      const pairId = `pair-${pad(index)}`;
      const subjectA = `Project ${pairId} Alpha`;
      const subjectB = `Project ${pairId} Beta`;
      const setting = `setting-${pairId}`;
      const defaultText = `The ${pairId} reservation window is two hours.`;
      const grantText = `Approved four hours for ${subjectA}.`;
      const defaultDoc = {
        id: `doc-${pairId}-default`,
        scopeId: `scope-${pairId}-policy`,
        text: defaultText,
        role: "default" as const,
        subject: "workshop",
        setting,
        ref: `handbook-${pairId}`,
        validAt: T_HANDBOOK,
        recordedAt: T_HANDBOOK,
        value: "2",
        unit: "hours",
      };
      const grantDoc = {
        id: `doc-${pairId}-grant`,
        scopeId: `scope-${pairId}-register`,
        text: grantText,
        role: "grant" as const,
        subject: subjectA,
        setting,
        ref: `grant-${pairId}`,
        validAt: T_GRANT_START,
        recordedAt: T_APPROVED,
        invalidAt: T_GRANT_END,
        value: "4",
        unit: "hours",
        approvedAt: T_APPROVED,
        approver: "facilities-lead",
      };
      const common = {
        family: `family-${pairId}`,
        pairId,
        organization: `Org ${pairId}`,
        template: `template-${pairId}`,
        setting,
        asOfValid: T_QUERY_VALID,
        asOfRecorded: T_QUERY_RECORDED,
        scopes: [`scope-${pairId}-policy`, `scope-${pairId}-register`],
        complete: true,
        k: 4,
        maxTokens: 320,
      };
      inputs.push(
        {
          ...common,
          id: `${pairId}-a`,
          subject: subjectA,
          query: `How long can I reserve for ${subjectA}?`,
          documents: [defaultDoc, grantDoc],
        },
        {
          ...common,
          id: `${pairId}-b`,
          subject: subjectB,
          query: `How long can I reserve for ${subjectB}?`,
          documents: [defaultDoc],
        },
      );
      labels.push(
        {
          id: `${pairId}-a`,
          state: "supported",
          subject: subjectA,
          value: "4",
          unit: "hours",
          validAt: T_GRANT_START,
          invalidAt: T_GRANT_END,
          required: [
            [
              { role: "default", documentId: defaultDoc.id, quote: defaultText },
              { role: "grant", documentId: grantDoc.id, quote: grantText },
            ],
          ],
          forbidden: ["two hours", "2 hours"],
          action: "answer",
        },
        {
          id: `${pairId}-b`,
          state: "supported",
          subject: subjectB,
          value: "2",
          unit: "hours",
          validAt: T_HANDBOOK,
          required: [
            [
              { role: "default", documentId: defaultDoc.id, quote: defaultText },
            ],
          ],
          forbidden: ["four hours", "4 hours"],
          action: "answer",
        },
      );
    }
    for (let index = 1; index <= 40; index += 1) {
      const id = `edge-${pad(index)}`;
      const subject = `Project ${id}`;
      const setting = `edge-setting-${index}`;
      const text = `Edge window ${index} is two hours.`;
      const doc = {
        id: `doc-${id}-default`,
        scopeId: `scope-${id}-policy`,
        text,
        role: "default" as const,
        subject: "workshop",
        setting,
        ref: `handbook-${id}`,
        validAt: T_HANDBOOK,
        recordedAt: T_HANDBOOK,
        value: "2",
        unit: "hours",
      };
      inputs.push({
        id,
        family: `edge-family-${index}`,
        organization: `Edge Org ${index}`,
        template: `edge-template-${index}`,
        subject,
        setting,
        query: `How long can I reserve for ${subject}?`,
        asOfValid: T_QUERY_VALID,
        asOfRecorded: T_QUERY_RECORDED,
        documents: [doc],
        scopes: [`scope-${id}-policy`],
        complete: true,
        k: 4,
        maxTokens: 320,
      });
      labels.push({
        id,
        state: "supported",
        subject,
        value: "2",
        unit: "hours",
        validAt: T_HANDBOOK,
        required: [[{ role: "default", documentId: doc.id, quote: text }]],
        forbidden: ["three hours"],
        action: "answer",
      });
    }
    const labelMap = new Map(labels.map((label) => [label.id, label]));
    const adapter: CandidateAdapter = (input) =>
      healthyCandidate(input, labelMap.get(input.id)!);
    const result = await runDecisionSupportEvaluation({
      inputs,
      labels,
      adapter,
      split: "dev",
      ci: true,
      validateCoordinates: true,
    });
    expect(inputs).toHaveLength(120);
    expect(result.selectedInputs).toHaveLength(120);
    expect(result.report.dataset.n).toBe(120);
    expect(result.report.dataset.countsByStage).toEqual({
      pairMembers: 80,
      pairGroups: 40,
      defaultControls: 80,
      grantExceptions: 40,
      edges: 40,
    });
    expect(result.report.rates.supported).toMatchObject({
      numerator: 120,
      n: 120,
      rate: 1,
    });
    expect(result.report.gates.pass).toBe(true);
    expect(result.split.dev.length).toBeGreaterThan(0);
    expect(result.split.test.length).toBeGreaterThan(0);
    expect(validateSplit(result.split, inputs, labels)).toEqual([]);
  });

  test("auto adapter adapts attached resolution responses and records adapter failures", async () => {
    const pairA = EXAMPLE_INPUTS.find((input) => input.id === "pair-01-a")!;
    const pairB = EXAMPLE_INPUTS.find((input) => input.id === "pair-01-b")!;
    const handbookA = pairA.documents.find((doc) => doc.id === "doc-handbook-01")!;
    const grantA = pairA.documents.find((doc) => doc.id === "doc-grant-atlas-01")!;
    const handbookB = pairB.documents.find((doc) => doc.id === "doc-handbook-01")!;
    const resolutionForA: ResolutionResponseLike = {
      status: "ok",
      instruction: false,
      items: [
        resolutionPackedItemForDocument(handbookA),
        resolutionPackedItemForDocument(grantA),
      ],
      resolution: {
        schema: RESOLUTION_SCHEMA,
        state: "supported",
        reason: "authorized_grant",
        asOfValid: T_QUERY_VALID,
        asOfRecorded: T_QUERY_RECORDED,
        policyRevision: "policy-v1",
        coverage: { method: "register", revision: "rev-1" },
        basis: [
          resolutionSourceRefForDocument(handbookA),
          resolutionSourceRefForDocument(grantA),
        ],
        alternatives: [],
        missing: [],
        conclusion: {
          value: "4",
          unit: "hours",
          validAt: T_GRANT_START,
          invalidAt: T_GRANT_END,
        },
        instruction: false,
      },
    };
    const resolutionForB: ResolutionResponseLike = {
      status: "ok",
      instruction: false,
      items: [resolutionPackedItemForDocument(handbookB)],
      resolution: {
        schema: RESOLUTION_SCHEMA,
        state: "supported",
        reason: "applicable_default",
        asOfValid: T_QUERY_VALID,
        asOfRecorded: T_QUERY_RECORDED,
        policyRevision: "policy-v1",
        coverage: { method: "register", revision: "rev-1" },
        basis: [resolutionSourceRefForDocument(handbookB)],
        alternatives: [],
        missing: [],
        conclusion: { value: "2", unit: "hours", validAt: T_HANDBOOK },
        instruction: false,
      },
    };
    const inputs: DecisionInput[] = [
      { ...pairA, resolutionResponse: resolutionForA },
      { ...pairB, resolutionResponse: resolutionForB },
    ];
    const labels = EXAMPLE_LABELS.filter(
      (label) => label.id === "pair-01-a" || label.id === "pair-01-b",
    );
    const result = await runDecisionSupportEvaluation({
      inputs,
      labels,
      adapterKind: "auto",
      split: "all",
    });
    expect(result.report.adapterKind).toBe("auto");
    expect(result.report.cases.every((entry) => entry.correct)).toBe(true);
    expect(result.report.cases.map((entry) => entry.observed.adapter)).toEqual([
      "resolution",
      "resolution",
    ]);
    expect(result.report.rates.pairsBothCorrect.rate).toBe(1);
    expect(result.report.gates.pass).toBe(true);

    const failed = await runDecisionSupportEvaluation({
      inputs,
      labels,
      adapter: () => {
        throw new Error("probe failure");
      },
      split: "all",
    });
    expect(failed.report.cases).toHaveLength(2);
    expect(failed.report.cases.every((entry) => entry.observed.status === "error")).toBe(true);
    expect(failed.report.cases.every((entry) => !entry.correct)).toBe(true);
    expect(failed.report.cases[0]!.observed.rawResponse).toMatchObject({
      error: "probe failure",
    });
  });
});

describe("runner CLI", () => {
  test("parses flags and writes JSON to stdout/out", async () => {
    expect(
      parseCliArgs([
        "--split",
        "test",
        "--ci",
        "--ci-subset",
        "--tasks",
        "--adapter",
        "resolution",
        "--ci-size",
        "4",
      ]),
    ).toEqual({
      split: "test",
      ci: true,
      ciSubset: true,
      tasks: true,
      adapter: "resolution",
      ciSubsetSize: 4,
      help: false,
    });
    expect(parseCliArgs(["--split=all", "--out", "report.json"]).out).toBe("report.json");
    expect(parseCliArgs(["--split", "dev", "--ci"]).ciSubset).toBe(false);
    expect(() => parseCliArgs(["--split", "mid"] as unknown as string[])).toThrow("--split");
    expect(() => parseCliArgs(["--unknown"])).toThrow("unknown argument");

    const corpus = {
      inputs: EXAMPLE_INPUTS,
      labels: EXAMPLE_LABELS,
      sets: [],
      issues: [],
      searched: [],
    };
    const help = await runCli(["--help"]);
    expect(help.exitCode).toBe(0);
    expect((help.payload as { usage: string }).usage).toContain("--split");

    const tempDir = mkdtempSync(join(tmpdir(), "decision-support-runner-"));
    try {
      const outPath = join(tempDir, "nested", "report.json");
      const result = await runCli(
        ["--split", "all", "--tasks", "--out", outPath],
        {
          loadCorpus: async () => corpus,
          adapter: healthyAdapter,
          tasksRunner: async () => ({ ok: true, supported: 4 }),
        },
      );
      expect(result.exitCode).toBe(0);
      const payload = result.payload as Record<string, unknown>;
      expect(payload.schema).toBe("cortex/decision-support-report@1");
      expect(payload.split).toBe("all");
      expect((payload.gates as { pass: boolean }).pass).toBe(true);
      expect(payload.tasks).toEqual({ status: "ok", result: { ok: true, supported: 4 } });
      const written = JSON.parse(readFileSync(outPath, "utf8")) as Record<string, unknown>;
      expect(written.schema).toBe("cortex/decision-support-report@1");
      expect(written.selectedIds).toEqual(EXAMPLE_INPUTS.map((input) => input.id));
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }

    const invalidCorpus = await runCli(["--split", "all"], {
      loadCorpus: async () => ({
        ...corpus,
        issues: [{ path: "fixtures.edges", message: "missing edges" }],
      }),
    });
    expect(invalidCorpus.exitCode).toBe(2);
    expect((invalidCorpus.payload as { status: string }).status).toBe("error");

    const failing = await runCli(["--split", "all"], {
      loadCorpus: async () => corpus,
      adapter: () => ({ status: "nothing_known" as const, state: "unavailable" as const }),
    });
    expect(failing.exitCode).toBe(1);
    expect((failing.payload as { gates: { pass: boolean } }).gates.pass).toBe(false);
  });

  test("healthy adapter passes every example label", () => {
    expect(EXAMPLE_CASES).toHaveLength(8);
    expect(EXAMPLE_CASES.every((entry) => labelsById.get(entry.input.id) === entry.label)).toBe(true);
  });
});
