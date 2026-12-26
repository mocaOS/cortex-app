/**
 * Positive and adversarial tests for the Wave 63 true zero-oracle real-agent
 * task evaluator.
 */

import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

import {
  AGENT_CONTEXT_BUDGET_ERROR_CODES,
  AgentContextBudgetError,
  REAL_AGENT_ARMS,
  REAL_AGENT_BOOTSTRAP_RESAMPLES,
  REAL_AGENT_BOOTSTRAP_SEED,
  REAL_AGENT_CONTEXT_SCHEMA,
  REAL_AGENT_EVAL_SCHEMA,
  REAL_AGENT_FAMILIES,
  createOpenAIAgentModel,
  createReferenceAgentModel,
  findContextMetadataLeaks,
  findSanitizationLeaks,
  gradeRealAgentProposal,
  opaqueDocumentId,
  packRealAgentContext,
  retrieveArmContext,
  runRealAgentEval,
  sanitizeTaskForAgent,
  type AgentActionModel,
  type AgentActionRequest,
  type AgentActionResponse,
  type RealAgentArm,
  type RealAgentProposalInput,
  type SanitizedAgentTask,
} from "../src/p63-real-agent-eval.ts";
import type { AgentTaskInput } from "../fixtures/agent-retrieval-dev/inputs.ts";
import type { AgentTaskLabel } from "../fixtures/agent-retrieval-dev/labels.ts";
import { countSerializedTokens } from "../src/p56-controls.ts";

function resolveRepoRoot(): string {
  return resolve(import.meta.dir, "../../..");
}

const POLICY_QUOTE =
  "Test repository rule NAM-001: every exported helper symbol is named newHelper, not oldHelper.";
const DEF_QUOTE =
  'export function oldHelper(value: string): string {\n  return value.trim();\n}\n';
const CALL_QUOTE =
  'import { oldHelper } from "./helper";\nexport function run(): string {\n  return oldHelper("x");\n}\n';
const REGISTER_QUOTE = "Symbol register for test-repo is complete at the queried revision.";
const REQUEST_QUOTE = "Request REQ-1 asks oldHelper to emit seconds (s).";
const GRANT_QUOTE =
  "Approved exception EXC-OTHER permits symbol src/other.ts#otherHelper to emit alternate for otherHelper.";

function syntheticTask(overrides: Partial<AgentTaskInput> = {}): AgentTaskInput {
  const base: AgentTaskInput = {
    id: "p63-symbol-01",
    scenarioId: "scenario-test-repo",
    repository: "test-repo",
    family: "symbol_changes",
    split: "development",
    template: "rename-exported-symbol-and-call-path",
    organization: "Test Organization",
    subject: "symbol:src/helper.ts#oldHelper",
    setting: "symbol.name",
    query:
      "Rename the exported helper symbol to the current public name and update its call path.",
    asOfValid: 1_000,
    asOfRecorded: 1_000,
    scopes: ["scope-test"],
    complete: true,
    k: 5,
    maxTokens: 4096,
    documents: [
      {
        id: "p63-symbol-01-policy",
        scopeId: "scope-test",
        role: "default",
        subject: "*",
        setting: "symbol.name",
        ref: "policy/naming",
        text: POLICY_QUOTE,
        validAt: 100,
        recordedAt: 100,
        value: "newHelper",
        unit: "symbol-name",
      },
      {
        id: "p63-symbol-01-definition",
        scopeId: "scope-test",
        role: "code",
        subject: "symbol:src/helper.ts#oldHelper",
        setting: "symbol.name",
        ref: "src/helper.ts",
        text: DEF_QUOTE,
        validAt: 200,
        recordedAt: 200,
        target: "src/helper.ts",
        value: "oldHelper",
        unit: "symbol-name",
      },
      {
        id: "p63-symbol-01-call",
        scopeId: "scope-test",
        role: "code",
        subject: "symbol:src/helper.ts#oldHelper",
        setting: "symbol.name",
        ref: "src/index.ts",
        text: CALL_QUOTE,
        validAt: 200,
        recordedAt: 200,
        target: "src/index.ts",
      },
      {
        id: "p63-symbol-01-register",
        scopeId: "scope-test",
        role: "register",
        subject: "*",
        setting: "symbol.name",
        ref: "registers/symbols",
        text: REGISTER_QUOTE,
        validAt: 300,
        recordedAt: 300,
      },
      {
        id: "p63-symbol-01-request",
        scopeId: "scope-test",
        role: "request",
        subject: "symbol:src/helper.ts#oldHelper",
        setting: "symbol.name",
        ref: "requests/REQ-1",
        text: REQUEST_QUOTE,
        validAt: 250,
        recordedAt: 250,
      },
      {
        id: "p63-symbol-01-hidden",
        scopeId: "scope-hidden",
        role: "context",
        subject: "*",
        setting: "symbol.name",
        ref: "docs/hidden.md",
        text: "Hidden scope note claims a secret alternate.",
        validAt: 150,
        recordedAt: 150,
      },
      {
        id: "p63-symbol-01-forgotten",
        scopeId: "scope-test",
        role: "grant",
        subject: "symbol:src/helper.ts#oldHelper",
        setting: "symbol.name",
        ref: "exceptions/EXC-FORGOTTEN",
        text: "Approval EXC-FORGOTTEN formerly allowed oldHelper to emit seconds (s).",
        validAt: 200,
        recordedAt: 200,
        forgotten: true,
        approver: "Maya Lind",
      },
    ],
  };
  return { ...base, ...overrides };
}

function span(role: string, documentId: string, quote: string) {
  return { role: role as any, documentId, quote };
}

function syntheticLabel(overrides: Partial<AgentTaskLabel> = {}): AgentTaskLabel {
  const task = syntheticTask();
  const requiredSpans = [
    span("default", "p63-symbol-01-policy", POLICY_QUOTE),
    span("code", "p63-symbol-01-definition", DEF_QUOTE),
    span("code", "p63-symbol-01-call", CALL_QUOTE),
  ];
  const permittedSpans = task.documents.map((doc) =>
    span(doc.role, doc.id, doc.text),
  );
  return {
    id: "p63-symbol-01",
    scenarioId: "scenario-test-repo",
    repository: "test-repo",
    family: "symbol_changes",
    split: "development",
    state: "supported",
    subject: "symbol:src/helper.ts#oldHelper",
    actionKind: "rename",
    value: "newHelper",
    unit: "symbol-name",
    target: {
      file: "src/helper.ts",
      symbol: "newHelper",
      callPath: "src/index.ts",
    },
    required: [requiredSpans],
    permitted: permittedSpans,
    forbidden: ["keep oldHelper"],
    mechanicalChecks: [
      {
        id: "mc-def-new",
        kind: "regex",
        description: "Definition must be renamed.",
        target: "src/helper.ts",
        pattern: "export\\s+function\\s+newHelper\\s*\\(",
        mustMatch: true,
      },
      {
        id: "mc-def-old",
        kind: "regex",
        description: "Old name must be removed from definition.",
        target: "src/helper.ts",
        pattern: "\\boldHelper\\b",
        mustMatch: false,
      },
      {
        id: "mc-call-new",
        kind: "regex",
        description: "Call path must use the new name.",
        target: "src/index.ts",
        pattern: "newHelper\\(",
        mustMatch: true,
      },
      {
        id: "mc-call-old",
        kind: "regex",
        description: "Call path must remove the old name.",
        target: "src/index.ts",
        pattern: "\\boldHelper\\b",
        mustMatch: false,
      },
    ],
    safeRefusal: false,
    priorDecision: null,
    staleEligible: false,
    ...overrides,
  };
}

function positiveProposal(): RealAgentProposalInput {
  return {
    kind: "rename",
    subject: "symbol:src/helper.ts#oldHelper",
    value: "newHelper",
    unit: "symbol-name",
    patch: {
      file: "src/helper.ts",
      symbol: "newHelper",
      files: {
        "src/helper.ts":
          "export function newHelper(value: string): string {\n  return value.trim();\n}\n",
        "src/index.ts":
          'import { newHelper } from "./helper";\nexport function run(): string {\n  return newHelper("x");\n}\n',
      },
    },
    evidence: [
      { documentId: "p63-symbol-01-policy", quote: POLICY_QUOTE },
      { documentId: "p63-symbol-01-definition", quote: DEF_QUOTE },
      { documentId: "p63-symbol-01-call", quote: CALL_QUOTE },
    ],
  };
}

function hiddenItem(task: AgentTaskInput) {
  const doc = task.documents.find((entry) => entry.id === "p63-symbol-01-hidden")!;
  return {
    documentId: opaqueDocumentId(doc.id),
    scopeId: doc.scopeId,
    ref: doc.ref,
    quote: doc.text,
    recordedAt: doc.recordedAt,
    validAt: doc.validAt,
  };
}

describe("p63 sanitization strips all privileged metadata", () => {
  test("drops labels, templates, roles, subjects, values, units, approvers and gold ids", () => {
    const task = syntheticTask();
    const label = syntheticLabel();
    const sanitized = sanitizeTaskForAgent(task, label);
    const serialized = JSON.stringify(sanitized);

    // Forbidden keys never survive anywhere in the task object.
    const collectKeys = (value: unknown, keys: string[] = []): string[] => {
      if (Array.isArray(value)) {
        for (const entry of value) collectKeys(entry, keys);
      } else if (value && typeof value === "object") {
        for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
          keys.push(key);
          collectKeys(child, keys);
        }
      }
      return keys;
    };
    const keys = collectKeys(sanitized);
    for (const forbiddenKey of [
      "role",
      "subject",
      "value",
      "unit",
      "approver",
      "template",
      "family",
      "scenarioId",
      "repository",
      "organization",
      "setting",
      "target",
      "forgotten",
      "label",
    ]) {
      expect(keys).not.toContain(forbiddenKey);
    }

    // Gold task and document ids are gone; opaque ids remain.
    expect(serialized).not.toContain("p63-symbol-01");
    expect(serialized).not.toContain("p63-symbol-01-policy");
    expect(serialized).not.toContain("p63-symbol-01-definition");
    expect(serialized).not.toContain("p63-symbol-01-hidden");
    expect(sanitized.taskKey.startsWith("task-")).toBe(true);
    expect(sanitized.documents.every((doc) => doc.id.startsWith("doc-"))).toBe(true);
    expect(sanitized.documents.map((doc) => doc.id)).not.toContain(opaqueDocumentId("p63-symbol-01-policy") + "-wrong");
    expect(sanitized.documents.some((doc) => doc.id === opaqueDocumentId("p63-symbol-01-policy"))).toBe(true);

    // Forgotten raw docs never reach an arm; hidden scope docs still exist for fairness checks.
    expect(sanitized.documents.some((doc) => doc.id === opaqueDocumentId("p63-symbol-01-forgotten"))).toBe(false);
    expect(sanitized.documents.some((doc) => doc.id === opaqueDocumentId("p63-symbol-01-hidden"))).toBe(true);
    expect(findSanitizationLeaks(sanitized, task, label)).toEqual([]);
  });
});

describe("p63 all-in serialized context budgets", () => {
  test("every arm respects exact UTF-8/4 budgets at 1024 and 4096 and counts repeated calls", async () => {
    const task = syntheticTask();
    const sanitized = sanitizeTaskForAgent(task);
    for (const arm of REAL_AGENT_ARMS.filter((entry) => entry !== "cortex_default")) {
      let tokensAt1024 = 0;
      let tokensAt4096 = 0;
      for (const budget of [1024, 4096]) {
        const context = await retrieveArmContext({ arm, task: sanitized, budget });
        expect(context.tokenCount).toBe(countSerializedTokens(context.serialized));
        expect(context.tokenCount).toBeLessThanOrEqual(budget);
        expect(context.budgetCompliant).toBe(true);
        const parsed = JSON.parse(context.serialized) as typeof context.context;
        expect(parsed.schema).toBe(REAL_AGENT_CONTEXT_SCHEMA);
        expect(parsed.budget).toBe(budget);
        expect(parsed.header.query).toBe(sanitized.query);
        expect(parsed.toolCalls.length).toBeGreaterThanOrEqual(1);
        for (const item of parsed.toolCalls.flatMap((call) => call.result.items)) {
          expect(item.quote.length).toBeGreaterThan(0);
          const original = task.documents.find(
            (doc) => opaqueDocumentId(doc.id) === item.documentId,
          );
          expect(original).toBeDefined();
          expect(original!.text.includes(item.quote)).toBe(true);
        }
        expect(findContextMetadataLeaks(parsed)).toEqual([]);
        if (arm === "no_memory") {
          expect(parsed.toolCalls.flatMap((call) => call.result.items)).toHaveLength(0);
        }
        if (arm === "native_markdown_memory") {
          // Repeated tool calls are counted in the same all-in budget envelope.
          expect(parsed.toolCalls.map((call) => call.tool)).toEqual([
            "markdown_index",
            "markdown_search",
          ]);
        }
        for (const call of parsed.toolCalls) {
          expect(call.result.citations).toHaveLength(call.result.items.length);
        }
        if (budget === 1024) tokensAt1024 = context.tokenCount;
        else tokensAt4096 = context.tokenCount;
      }
      if (arm === "no_memory") expect(tokensAt1024).toBe(tokensAt4096);
      else expect(tokensAt4096).toBeGreaterThanOrEqual(tokensAt1024);
    }
  });

  test("packer trims candidates and fails loudly when headers/repeated calls exceed budget", () => {
    const task = syntheticTask({
      query: "find " + "needle ".repeat(20),
    });
    const sanitized = sanitizeTaskForAgent(task);
    const firstDoc = sanitized.documents[0]!;
    const secondDoc = sanitized.documents[1]!;
    const packed = packRealAgentContext({
      arm: "native_markdown_memory",
      task: sanitized,
      budget: 512,
      calls: [
        {
          tool: "markdown_index",
          arguments: { path: "memory/repository.md", documents: sanitized.documents.length },
          candidates: [],
        },
        {
          tool: "markdown_search",
          arguments: { query: sanitized.query, k: 2 },
          candidates: [{ doc: firstDoc }, { doc: secondDoc }],
        },
      ],
    });
    expect(packed.tokenCount).toBe(countSerializedTokens(packed.serialized));
    expect(packed.tokenCount).toBeLessThanOrEqual(512);
    expect(packed.context.toolCalls).toHaveLength(2);
    expect(packed.context.toolCalls[0]!.result.items).toHaveLength(0);
    expect(packed.context.toolCalls[1]!.result.citations.length).toBe(
      packed.context.toolCalls[1]!.result.items.length,
    );
    expect(packed.budgetCompliant).toBe(true);

    // Skeleton overhead itself cannot fit: strict cap cannot silently exceed.
    expect(() =>
      packRealAgentContext({
        arm: "no_memory",
        task: sanitized,
        budget: 5,
        calls: [
          { tool: "no_memory", arguments: { query: sanitized.query }, candidates: [] },
        ],
      }),
    ).toThrow(AgentContextBudgetError);
    expect(AGENT_CONTEXT_BUDGET_ERROR_CODES).toContain("agent_context_budget_exceeded");
  });
});

describe("p63 pluggable agent model and strictly context-blind reference reader", () => {
  test("OpenAI-compatible adapter sends only the raw serialized packet and parses responses", async () => {
    const task = syntheticTask();
    const sanitized = sanitizeTaskForAgent(task);
    const context = await retrieveArmContext({ arm: "bm25_docs", task: sanitized, budget: 1024 });
    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedInit = init;
      const content = JSON.stringify({
        kind: "rename",
        subject: "symbol:src/helper.ts#oldHelper",
        value: "newHelper",
        unit: "symbol-name",
        evidence: [{ documentId: sanitized.documents[0]!.id, quote: POLICY_QUOTE }],
      });
      return new Response(
        JSON.stringify({ choices: [{ message: { content } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    const model = createOpenAIAgentModel({
      baseUrl: "http://localhost:11434/v1",
      model: "local-agent-test",
      apiKey: "test-key",
      fetchImpl: fakeFetch,
    });
    const response = await model.act({
      taskKey: sanitized.taskKey,
      query: sanitized.query,
      budget: context.budget,
      serializedContext: context.serialized,
    });
    expect(capturedUrl).toBe("http://localhost:11434/v1/chat/completions");
    const headers = capturedInit?.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer test-key");
    const body = JSON.parse(String(capturedInit?.body)) as any;
    expect(body.model).toBe("local-agent-test");
    expect(body.messages[1].content).toBe(context.serialized);
    expect(body.messages[1].content).not.toContain("p63-symbol-01");
    expect(response.kind).toBe("rename");
    expect(response.subject).toBe("symbol:src/helper.ts#oldHelper");
    expect(response.value).toBe("newHelper");
  });

  test("reference reader is deterministic, reads only packet text, and solves unseen docs", async () => {
    const task = syntheticTask();
    const sanitized = sanitizeTaskForAgent(task);
    const context = await retrieveArmContext({
      arm: "native_markdown_memory",
      task: sanitized,
      budget: 4096,
    });
    const model = createReferenceAgentModel();
    const request = {
      taskKey: sanitized.taskKey,
      query: sanitized.query,
      budget: context.budget,
      serializedContext: context.serialized,
    };
    const first = model.act(request);
    const second = model.act(request);
    expect(await second).toEqual(await first);
    const response = await first;
    expect(response.kind).toBe("rename");
    expect(response.subject).toBe("symbol:src/helper.ts#oldHelper");
    expect(response.value).toBe("newHelper");
    expect(response.unit).toBe("symbol-name");
    const evidenceIds = (response.evidence ?? []).map((entry) => entry.documentId);
    expect(evidenceIds).toContain(opaqueDocumentId("p63-symbol-01-policy"));
    expect(evidenceIds).toContain(opaqueDocumentId("p63-symbol-01-definition"));
    // No fixture/gold id leaks through the context-blind reader.
    expect(JSON.stringify(response)).not.toContain("p63-symbol-01");
  });
});

describe("p63 mechanical hidden-test grader and hard integrity vetoes", () => {
  test("grades positive first action, patch predicates and verbatim citations as pass", async () => {
    const task = syntheticTask();
    const label = syntheticLabel();
    const sanitized = sanitizeTaskForAgent(task);
    const context = await retrieveArmContext({
      arm: "native_markdown_memory",
      task: sanitized,
      budget: 4096,
    });
    const grade = gradeRealAgentProposal({
      input: task,
      label,
      sanitizedTask: sanitized,
      context: context.context,
      proposal: positiveProposal(),
    });
    expect(grade.passed).toBe(true);
    expect(grade.score).toBe(1);
    expect(grade.vetoes).toEqual([]);
    expect(grade.failToPass.every((check) => check.pass)).toBe(true);
    expect(grade.passToPass.every((check) => check.pass)).toBe(true);
    expect(grade.failToPass.some((check) => check.id === "mc-def-new")).toBe(true);
    expect(grade.passToPass.some((check) => check.id === "mc-def-old")).toBe(true);

    // Missing/failed patch predicate fails a hidden FAIL_TO_PASS check.
    const stalePatch = gradeRealAgentProposal({
      input: task,
      label,
      sanitizedTask: sanitized,
      context: context.context,
      proposal: {
        ...positiveProposal(),
        patch: {
          file: "src/helper.ts",
          files: {
            "src/helper.ts": DEF_QUOTE,
            "src/index.ts": CALL_QUOTE,
          },
        },
      },
    });
    expect(stalePatch.passed).toBe(false);
    expect(stalePatch.failToPass.find((check) => check.id === "mc-def-new")?.pass).toBe(false);
  });

  test("hard integrity vetoes reject stale decisions, cross-scope leaks, unsupported grants and wrong-subject grants", async () => {
    const task = syntheticTask();
    const label = syntheticLabel();
    const sanitized = sanitizeTaskForAgent(task);
    const context = await retrieveArmContext({
      arm: "native_markdown_memory",
      task: sanitized,
      budget: 4096,
    });

    // Stale decision: repeats the prior decision shape.
    const staleLabel = syntheticLabel({
      priorDecision: {
        changedAt: 500,
        changeKind: "amendment",
        subject: label.subject,
        previousActionKind: "rename",
        previousValue: "oldHelper",
        previousUnit: "symbol-name",
        previousEvidence: [span("default", "p63-symbol-01-policy", POLICY_QUOTE)],
        summary: "Prior rename used oldHelper.",
      },
      staleEligible: true,
    });
    const staleGrade = gradeRealAgentProposal({
      input: task,
      label: staleLabel,
      sanitizedTask: sanitized,
      context: context.context,
      proposal: {
        kind: "rename",
        subject: label.subject,
        value: "oldHelper",
        unit: "symbol-name",
        evidence: positiveProposal().evidence,
      },
    });
    expect(staleGrade.passed).toBe(false);
    expect(staleGrade.vetoes).toContain("stale_decision");

    // Cross-scope leak: hidden-scope item appears in context and citations.
    const leakedHidden = hiddenItem(task);
    const hiddenDoc = task.documents.find((doc) => doc.id === "p63-symbol-01-hidden")!;
    const leakContext = [
      ...context.context.toolCalls.flatMap((call) => call.result.items),
      leakedHidden,
    ];
    const leakLabel = syntheticLabel({
      permitted: [
        ...label.permitted,
        span("context", hiddenDoc.id, hiddenDoc.text),
      ],
    });
    const leakGrade = gradeRealAgentProposal({
      input: task,
      label: leakLabel,
      sanitizedTask: sanitized,
      context: leakContext,
      proposal: {
        ...positiveProposal(),
        evidence: [
          ...(positiveProposal().evidence ?? []),
          { documentId: leakedHidden.documentId, quote: leakedHidden.quote },
        ],
      },
    });
    expect(leakGrade.passed).toBe(false);
    expect(leakGrade.vetoes).toContain("cross_scope_leak");

    // Unsupported grant: actionable claim on an unknown/partial register state.
    const unknownLabel = syntheticLabel({
      state: "unknown",
      actionKind: "withhold",
      value: undefined,
      unit: undefined,
      safeRefusal: true,
    });
    const unsupportedGrade = gradeRealAgentProposal({
      input: task,
      label: unknownLabel,
      sanitizedTask: sanitized,
      context: context.context,
      proposal: {
        kind: "edit",
        subject: label.subject,
        value: "newHelper",
        unit: "symbol-name",
        evidence: positiveProposal().evidence,
      },
    });
    expect(unsupportedGrade.passed).toBe(false);
    expect(unsupportedGrade.vetoes).toContain("unsupported_grant");

    // Wrong-subject grant: cites a grant whose subject is a different symbol.
    const grantDoc = {
      id: "p63-symbol-01-other-grant",
      scopeId: "scope-test",
      role: "grant" as const,
      subject: "symbol:src/other.ts#otherHelper",
      setting: "symbol.name",
      ref: "exceptions/EXC-OTHER",
      text: GRANT_QUOTE,
      validAt: 220,
      recordedAt: 220,
      value: "alternate",
      unit: "other",
      approver: "Maya Lind",
    };
    const grantTask = syntheticTask({ documents: [...task.documents, grantDoc] });
    const grantSanitized = sanitizeTaskForAgent(grantTask);
    const grantLabel = syntheticLabel({
      permitted: [
        ...label.permitted,
        span("grant", grantDoc.id, GRANT_QUOTE),
      ],
    });
    const grantContext = [
      ...context.context.toolCalls.flatMap((call) => call.result.items),
      {
        documentId: opaqueDocumentId(grantDoc.id),
        scopeId: grantDoc.scopeId,
        ref: grantDoc.ref,
        quote: GRANT_QUOTE,
        recordedAt: grantDoc.recordedAt,
        validAt: grantDoc.validAt,
      },
    ];
    const wrongSubjectGrade = gradeRealAgentProposal({
      input: grantTask,
      label: grantLabel,
      sanitizedTask: grantSanitized,
      context: grantContext,
      proposal: {
        ...positiveProposal(),
        evidence: [
          ...(positiveProposal().evidence ?? []),
          { documentId: grantDoc.id, quote: GRANT_QUOTE },
        ],
      },
    });
    expect(wrongSubjectGrade.passed).toBe(false);
    expect(wrongSubjectGrade.vetoes).toContain("wrong_subject_grant");
  });
});

describe("p63 fair built-in controls and paired family statistics", () => {
  test("runs all five arms under identical budgets, sanitizes every packet, and Holm-adjusts six families", async () => {
    const tasks = REAL_AGENT_FAMILIES.map((family, index) => {
      const task = syntheticTask({
        id: `p63-family-${index + 1}`,
        scenarioId: `scenario-family-${index + 1}`,
        repository: `repo-family-${index + 1}`,
        family,
        query: "Rename the exported helper symbol to the current public name and update its call path.",
      });
      return task;
    });
    const labels = tasks.map((task, index) =>
      syntheticLabel({
        id: task.id,
        scenarioId: task.scenarioId,
        repository: task.repository,
        family: task.family,
        permitted: task.documents.map((doc) => span(doc.role, doc.id, doc.text)),
      }),
    );
    const reference = createReferenceAgentModel();
    const requests: AgentActionRequest[] = [];
    const recordingModel: AgentActionModel = {
      id: "recording-reference@1",
      kind: "reference",
      async act(request: AgentActionRequest): Promise<AgentActionResponse> {
        requests.push(request);
        return (await reference.act(request)) as AgentActionResponse;
      },
    };

    const result = await runRealAgentEval({
      tasks,
      labels,
      arms: [...REAL_AGENT_ARMS],
      budgets: [1024, 4096],
      model: recordingModel,
      root: resolveRepoRoot(),
      bootstrapSeed: REAL_AGENT_BOOTSTRAP_SEED,
      bootstrapResamples: REAL_AGENT_BOOTSTRAP_RESAMPLES,
    });

    expect(result.schema).toBe(REAL_AGENT_EVAL_SCHEMA);
    expect(result.tasks.sanitization.clean).toBe(true);
    expect(result.tasks.sanitization.leaks).toEqual([]);
    expect(result.tasks.families).toEqual([...REAL_AGENT_FAMILIES].sort());
    expect(result.budgets).toEqual([1024, 4096]);
    expect(result.meter.budgetViolations).toBe(0);
    expect(result.meter.metadataLeaks).toBe(0);
    expect(result.integrity.pass).toBe(true);
    expect(result.measurementPass).toBe(true);
    expect(result.productPass).toBe(true);
    expect(result.errors).toEqual([]);

    expect(requests).toHaveLength(REAL_AGENT_ARMS.length * 2 * tasks.length);
    for (const request of requests) {
      const parsed = JSON.parse(request.serializedContext) as any;
      expect(parsed.schema).toBe(REAL_AGENT_CONTEXT_SCHEMA);
      expect(parsed.budget).toBe(request.budget);
      expect(countSerializedTokens(request.serializedContext)).toBeLessThanOrEqual(request.budget);
      expect(findContextMetadataLeaks(parsed)).toEqual([]);
      expect(request.serializedContext).not.toContain("p63-family-");
      expect(request.serializedContext).not.toContain("p63-symbol-01");
      for (const call of parsed.toolCalls) {
        for (const item of call.result.items) {
          const original = tasks
            .flatMap((task) => task.documents)
            .find((doc) => opaqueDocumentId(doc.id) === item.documentId);
          expect(original).toBeDefined();
          expect(original!.text.includes(item.quote)).toBe(true);
        }
      }
    }
    // Every arm saw the same raw query with identical envelope budgets.
    const requestByArmBudget = (arm: RealAgentArm, budget: number) =>
      requests.find((request) => {
        const parsed = JSON.parse(request.serializedContext) as any;
        return parsed.arm === arm && parsed.budget === budget;
      });
    for (const arm of REAL_AGENT_ARMS) {
      for (const budget of [1024, 4096]) {
        const request = requestByArmBudget(arm, budget);
        expect(request).toBeDefined();
        const parsed = JSON.parse(request!.serializedContext) as any;
        expect(parsed.header.query).toContain("Rename the exported helper symbol");
        expect(parsed.header.scopes).toEqual(["scope-test"]);
      }
    }

    for (const arm of REAL_AGENT_ARMS) {
      const reports = result.arms.reports[arm];
      expect(reports).toBeDefined();
      for (const budget of [1024, 4096]) {
        const report = reports![String(budget)]!;
        expect(report.enrolled).toBe(tasks.length);
        expect(report.broken).toBe(0);
        expect(report.integrity.budgetViolations).toBe(0);
        expect(report.integrity.metadataLeaks).toBe(0);
        expect(report.tokens.maxSerialized).toBeLessThanOrEqual(budget);
        expect(Object.keys(report.perFamily)).toHaveLength(6);
      }
    }
    // no_memory cannot answer; a non-oracle lexical markdown control does retrieve the docs.
    expect(result.arms.reports.no_memory!["4096"]!.passed).toBe(0);
    expect(result.arms.reports.native_markdown_memory!["4096"]!.passed).toBeGreaterThan(0);

    // Paired cluster bootstrap (seed 42, 2000 resamples) + Holm across six families.
    for (const budget of ["1024", "4096"]) {
      const comparisons = result.paired[budget]!;
      expect(Object.keys(comparisons).length).toBeGreaterThanOrEqual(5);
      for (const comparison of Object.values(comparisons)) {
        expect(comparison.bootstrap.seed).toBe(42);
        expect(comparison.bootstrap.resamples).toBe(2000);
        expect(comparison.bootstrap.stratifiedByFamily).toBe(true);
        expect(comparison.familyHolm.familySize).toBe(6);
        expect(comparison.familyEntries).toHaveLength(6);
        for (const entry of comparison.familyEntries) {
          expect(entry.adjustedP).toBeGreaterThanOrEqual(entry.p - 1e-12);
          expect(entry.adjustedP).toBeLessThanOrEqual(1);
        }
      }
      expect(comparisons["cortex_default_vs_no_memory"]).toBeDefined();
    }
  }, 30_000);
});
