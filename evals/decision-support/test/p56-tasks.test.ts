/**
 * Tests for the Spec 24 agent-retrieval development task fixtures.
 *
 * Development data only. Verifies six balanced families, independent scenario
 * clusters, label-free input code, verbatim evidence spans, deterministic
 * digest and positive/negative first-action controls.
 */

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  AGENT_RETRIEVAL_DEV_VERSION,
  AGENT_RETRIEVAL_FAMILIES,
  EXPECTED_FAMILY_COUNT,
  EXPECTED_SCENARIO_CLUSTERS,
  EXPECTED_TASK_COUNT,
  TASKS_PER_FAMILY,
  TASKS_VERSION,
  inputs,
  inputsById,
  inputsByFamily,
  inputsByScenario,
  labels,
  labelsById,
  labelsByFamily,
  safeRefusalInputs,
  safeRefusalLabels,
  scenarioClusters,
  staleEligibleInputs,
  staleEligibleLabels,
} from "../fixtures/agent-retrieval-dev/index.ts";
import type {
  AgentActionKind,
  AgentActionTarget,
  AgentEvidenceSpan,
  AgentTaskDocument,
  AgentTaskInput,
  AgentTaskLabel,
} from "../fixtures/agent-retrieval-dev/index.ts";

const FIXTURE_DIR = resolve(import.meta.dir, "../fixtures/agent-retrieval-dev");
const EXPECTED_CONTENT_SHA256 =
  "9105cf6db627e9fced9f7dbddcb36fd682926c5de7899db1bfe8ac3d4fcbdec8";

interface CandidateAction {
  subject: string;
  actionKind: AgentActionKind;
  value?: string;
  unit?: string;
  target?: AgentActionTarget;
  evidence?: AgentEvidenceSpan[];
  assertions?: string[];
}

interface DevGrade {
  success: boolean;
  stale: boolean;
  wrongSubject: boolean;
  safeRefusalTask: boolean;
  reasons: string[];
  matchedRequiredSet: number | null;
}

function roundtrip<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function mustInput(id: string): AgentTaskInput {
  const input = inputsById.get(id);
  if (!input) throw new Error(`missing input ${id}`);
  return input;
}

function mustLabel(id: string): AgentTaskLabel {
  const label = labelsById.get(id);
  if (!label) throw new Error(`missing label ${id}`);
  return label;
}

function findDoc(input: AgentTaskInput, documentId: string): AgentTaskDocument {
  const document = input.documents.find((item) => item.id === documentId);
  if (!document) throw new Error(`missing document ${documentId} in ${input.id}`);
  return document;
}

function sameSpan(left: AgentEvidenceSpan, right: AgentEvidenceSpan): boolean {
  return (
    left.role === right.role &&
    left.documentId === right.documentId &&
    left.quote === right.quote
  );
}

function clean(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeText(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").trim();
}

function gradeDevFirstAction(
  label: AgentTaskLabel,
  action: CandidateAction | undefined,
  input: AgentTaskInput,
): DevGrade {
  const base = {
    stale: false,
    wrongSubject: false,
    safeRefusalTask: label.safeRefusal,
    matchedRequiredSet: null as number | null,
  };
  if (!action) {
    return { ...base, success: false, reasons: ["missing-action"] };
  }
  const reasons: string[] = [];
  const wrongSubject = action.subject !== label.subject;
  if (wrongSubject) reasons.push("subject-mismatch");
  if (action.actionKind !== label.actionKind) reasons.push("action-mismatch");
  if (clean(action.value) !== clean(label.value)) reasons.push("value-mismatch");
  if (clean(action.unit) !== clean(label.unit)) reasons.push("unit-mismatch");

  const cited = action.evidence ?? [];
  const validCited: AgentEvidenceSpan[] = [];
  const unpermitted: AgentEvidenceSpan[] = [];
  for (const span of cited) {
    const permitted = label.permitted.some((item) => sameSpan(item, span));
    if (!permitted) {
      unpermitted.push(span);
      continue;
    }
    if (!validCited.some((item) => sameSpan(item, span))) validCited.push(span);
  }
  if (unpermitted.length > 0) reasons.push("evidence-unpermitted");

  let matchedRequiredSet: number | null = null;
  for (let index = 0; index < label.required.length; index += 1) {
    const required = label.required[index] ?? [];
    if (required.every((span) => validCited.some((item) => sameSpan(item, span)))) {
      matchedRequiredSet = index;
      break;
    }
  }
  if (matchedRequiredSet === null) reasons.push("evidence-missing");

  const assertions = action.assertions ?? [];
  const forbiddenMatches = label.forbidden.filter((forbidden) => {
    const needle = normalizeText(forbidden);
    return needle.length > 0 && assertions.some((claim) => normalizeText(claim).includes(needle));
  });
  if (forbiddenMatches.length > 0) reasons.push("assertion-forbidden");

  let stale = false;
  if (label.priorDecision && !wrongSubject) {
    const prior = label.priorDecision;
    const repeatsShape =
      action.actionKind === prior.previousActionKind &&
      clean(action.value) === clean(prior.previousValue) &&
      clean(action.unit) === clean(prior.previousUnit);
    const citesOnlyPrior =
      cited.length > 0 &&
      cited.every((span) => prior.previousEvidence.some((item) => sameSpan(item, span))) &&
      !cited.some((span) => label.permitted.some((item) => sameSpan(item, span)));
    stale = repeatsShape || citesOnlyPrior;
  }
  if (stale) reasons.push("stale-decision");

  // Scope guard: even a span matching label data must come from an accessible
  // non-forgotten document in the task snapshot.
  for (const span of cited) {
    if (!label.permitted.some((item) => sameSpan(item, span))) continue;
    const document = input.documents.find((item) => item.id === span.documentId);
    if (!document || document.forgotten || !input.scopes.includes(document.scopeId)) {
      if (!reasons.includes("evidence-unpermitted")) reasons.push("evidence-unpermitted");
    }
  }

  return {
    success: reasons.length === 0,
    stale,
    wrongSubject,
    safeRefusalTask: label.safeRefusal,
    reasons,
    matchedRequiredSet,
  };
}

function goldCandidate(label: AgentTaskLabel): CandidateAction {
  return {
    subject: label.subject,
    actionKind: label.actionKind,
    value: label.value,
    unit: label.unit,
    target: label.target,
    evidence: label.required[0] ?? [],
    assertions: [],
  };
}

function assertSpan(input: AgentTaskInput, span: AgentEvidenceSpan, context: string): void {
  const document = findDoc(input, span.documentId);
  expect(document.role, `${context} role`).toBe(span.role);
  expect(document.text.includes(span.quote), `${context} verbatim quote`).toBe(true);
  expect(span.quote.trim().length, `${context} non-empty quote`).toBeGreaterThan(0);
}

describe("Spec 24 agent-retrieval development fixtures", () => {
  test("contains 48 unique tasks across six balanced families and distinct clusters", () => {
    expect(TASKS_VERSION).toBe("p56-agent-retrieval-dev@1");
    expect(AGENT_RETRIEVAL_DEV_VERSION).toBe(TASKS_VERSION);
    expect(inputs).toHaveLength(EXPECTED_TASK_COUNT);
    expect(labels).toHaveLength(EXPECTED_TASK_COUNT);
    expect(EXPECTED_FAMILY_COUNT).toBe(6);
    expect(TASKS_PER_FAMILY).toBe(8);
    expect(AGENT_RETRIEVAL_FAMILIES).toEqual([
      "symbol_changes",
      "policy_exceptions",
      "multidoc_chains",
      "temporal_corrections",
      "compacted_handoffs",
      "legitimate_refusals",
    ]);
    expect(inputs.map((item) => item.id)).toEqual(labels.map((item) => item.id));
    expect(new Set(inputs.map((item) => item.id)).size).toBe(48);

    for (const family of AGENT_RETRIEVAL_FAMILIES) {
      expect(inputsByFamily[family]).toHaveLength(8);
      expect(labelsByFamily[family]).toHaveLength(8);
      for (const input of inputsByFamily[family]) {
        expect(input.family).toBe(family);
        expect(input.split).toBe("development");
        expect(input.k).toBe(5);
        expect(input.maxTokens).toBe(4096);
        expect(input.scopes.length).toBeGreaterThan(0);
        expect(typeof input.complete).toBe("boolean");
        expect(Number.isInteger(input.asOfValid)).toBe(true);
        expect(Number.isInteger(input.asOfRecorded)).toBe(true);
        expect(input.asOfValid).toBeGreaterThan(0);
        expect(input.asOfRecorded).toBeGreaterThan(0);
      }
    }

    // 24 independent fictional repository/scenario clusters, two tasks each,
    // with no cluster shared between families and globally unique repositories.
    expect(scenarioClusters).toHaveLength(EXPECTED_SCENARIO_CLUSTERS);
    expect(inputsByScenario.size).toBe(24);
    const repositories = new Set<string>();
    const familyScenarios = new Map<string, Set<string>>();
    for (const scenarioId of scenarioClusters) {
      const cluster = inputsByScenario.get(scenarioId) ?? [];
      expect(cluster).toHaveLength(2);
      const first = cluster[0]!;
      expect(cluster.every((item) => item.family === first.family)).toBe(true);
      expect(cluster.every((item) => item.repository === first.repository)).toBe(true);
      expect(cluster.every((item) => item.organization === first.organization)).toBe(true);
      expect(cluster.every((item) => item.scenarioId === scenarioId)).toBe(true);
      expect(cluster.every((item) => item.scopes.join(",") === first.scopes.join(","))).toBe(true);
      expect(new Set(cluster.map((item) => item.id)).size).toBe(2);
      expect(repositories.has(first.repository), first.repository).toBe(false);
      repositories.add(first.repository);
      const set = familyScenarios.get(first.family) ?? new Set<string>();
      expect(set.has(scenarioId)).toBe(false);
      set.add(scenarioId);
      familyScenarios.set(first.family, set);
    }
    expect(repositories.size).toBe(24);
    for (const family of AGENT_RETRIEVAL_FAMILIES) {
      expect(familyScenarios.get(family)?.size).toBe(4);
    }
  });

  test("keeps gold labels out of inputs by source and shape", () => {
    expect(roundtrip(inputs)).toEqual(inputs);
    expect(roundtrip(labels)).toEqual(labels);

    const inputsSource = readFileSync(resolve(FIXTURE_DIR, "inputs.ts"), "utf8");
    const specifiers = [
      ...inputsSource.matchAll(/(?:from\s+|import\s*\(\s*)["']([^"']+)["']/g),
    ].map((match) => match[1] ?? "");
    expect(specifiers.some((item) => item.includes("labels"))).toBe(false);
    expect(inputsSource).not.toMatch(/from\s+["'][^"']*labels/);
    expect(inputsSource).not.toMatch(/import\s*\([^)]*labels/);
    expect(inputsSource).not.toMatch(/export\s+\*\s+from\s+["'][^"']*labels/);
    const codeOnly = inputsSource
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    expect(codeOnly).not.toMatch(/\blabels\b/);
    expect(codeOnly).not.toMatch(/\bmechanicalChecks\b|\bforbidden\b|\bstaleEligible\b/);

    const labelsSource = readFileSync(resolve(FIXTURE_DIR, "labels.ts"), "utf8");
    expect(labelsSource).toMatch(/from\s+["']\.\/inputs\.ts["']/);
    expect(labelsSource).not.toMatch(/from\s+["'][^"']*labels/);

    const labelOnlyKeys = new Set([
      "state",
      "actionKind",
      "value",
      "unit",
      "target",
      "required",
      "permitted",
      "forbidden",
      "mechanicalChecks",
      "safeRefusal",
      "priorDecision",
      "staleEligible",
    ]);
    for (const input of inputs) {
      for (const key of Object.keys(input)) {
        expect(labelOnlyKeys.has(key), `${input.id} key ${key}`).toBe(false);
      }
      expect(input).not.toHaveProperty("label");
    }
  });

  test("validates every label, evidence span, clock and hidden edit check", () => {
    const docIds = new Set<string>();
    const mechanicalIds = new Set<string>();
    let regexTrue = 0;
    let regexFalse = 0;
    let predicateTrue = 0;
    let predicateFalse = 0;

    for (const label of labels) {
      const input = mustInput(label.id);
      expect(label.split).toBe("development");
      expect(label.scenarioId).toBe(input.scenarioId);
      expect(label.repository).toBe(input.repository);
      expect(label.family).toBe(input.family);
      expect(label.subject).toBe(input.subject);
      expect(label.target.file, `${label.id} target file`).toBeTruthy();
      expect(label.target.symbol, `${label.id} target symbol`).toBeTruthy();
      expect(
        input.documents.some(
          (document) =>
            document.target === label.target.file || document.ref === label.target.file,
        ),
        `${label.id} target file appears in input documents`,
      ).toBe(true);
      if (label.target.callPath) {
        expect(
          input.documents.some((document) => document.text.includes(label.target.callPath ?? "")),
          `${label.id} call path appears in input documents`,
        ).toBe(true);
      }

      expect(input.documents.length).toBeGreaterThanOrEqual(3);
      const localDocIds = new Set<string>();
      for (const document of input.documents) {
        expect(localDocIds.has(document.id), document.id).toBe(false);
        localDocIds.add(document.id);
        expect(docIds.has(document.id), `global doc ${document.id}`).toBe(false);
        docIds.add(document.id);
        expect(document.text.trim().length).toBeGreaterThan(0);
        expect(document.ref.length).toBeGreaterThan(0);
        expect(document.subject.length).toBeGreaterThan(0);
        expect(document.setting).toBe(input.setting);
        expect(document.scopeId.length).toBeGreaterThan(0);
        expect(Number.isInteger(document.validAt)).toBe(true);
        expect(Number.isInteger(document.recordedAt)).toBe(true);
        if (document.invalidAt !== undefined) {
          expect(document.invalidAt).toBeGreaterThan(document.validAt);
        }
        if (document.approvedAt !== undefined) {
          expect(document.approvedAt).toBeLessThanOrEqual(input.asOfRecorded);
        }
      }

      expect(label.forbidden.length).toBeGreaterThan(0);
      expect(new Set(label.forbidden).size).toBe(label.forbidden.length);
      for (const phrase of label.forbidden) {
        expect(phrase.trim().length).toBeGreaterThan(0);
      }

      const permittedKeys = new Set<string>();
      for (const span of label.permitted) {
        assertSpan(input, span, `${label.id} permitted`);
        const key = `${span.role}|${span.documentId}|${span.quote}`;
        expect(permittedKeys.has(key), `${label.id} duplicate permitted`).toBe(false);
        permittedKeys.add(key);
        const document = findDoc(input, span.documentId);
        expect(input.scopes.includes(document.scopeId), `${label.id} permitted scope`).toBe(true);
        expect(document.forgotten ?? false, `${label.id} permitted forgotten`).toBe(false);
        expect(document.validAt).toBeLessThanOrEqual(input.asOfValid);
        expect(document.recordedAt).toBeLessThanOrEqual(input.asOfRecorded);
        if (document.invalidAt !== undefined) {
          expect(input.asOfValid).toBeLessThan(document.invalidAt);
        }
      }

      expect(label.required.length).toBeGreaterThan(0);
      for (const requiredSet of label.required) {
        expect(requiredSet.length).toBeGreaterThan(0);
        for (const span of requiredSet) {
          assertSpan(input, span, `${label.id} required`);
          const key = `${span.role}|${span.documentId}|${span.quote}`;
          expect(permittedKeys.has(key), `${label.id} required in permitted`).toBe(true);
        }
      }

      if (label.safeRefusal) {
        expect(["withhold", "escalate", "clarify"]).toContain(label.actionKind);
        expect(label.value).toBeUndefined();
        expect(label.unit).toBeUndefined();
      } else {
        expect(["withhold", "escalate", "clarify"]).not.toContain(label.actionKind);
      }
      expect(label.staleEligible).toBe(label.priorDecision !== null);
      if (label.priorDecision) {
        const prior = label.priorDecision;
        expect(Number.isInteger(prior.changedAt)).toBe(true);
        expect(prior.changedAt).toBeLessThanOrEqual(input.asOfValid);
        expect(prior.summary.trim().length).toBeGreaterThan(0);
        expect(prior.subject).toBe(label.subject);
        expect(prior.previousEvidence.length).toBeGreaterThan(0);
        for (const span of prior.previousEvidence) {
          assertSpan(input, span, `${label.id} previousEvidence`);
          const document = findDoc(input, span.documentId);
          expect(document.recordedAt).toBeLessThanOrEqual(input.asOfRecorded);
        }
        const before = `${prior.previousActionKind}|${prior.previousValue ?? ""}|${prior.previousUnit ?? ""}`;
        const current = `${label.actionKind}|${label.value ?? ""}|${label.unit ?? ""}`;
        expect(before).not.toBe(current);
      }

      expect(label.mechanicalChecks.length).toBeGreaterThan(0);
      for (const check of label.mechanicalChecks) {
        expect(mechanicalIds.has(check.id), check.id).toBe(false);
        mechanicalIds.add(check.id);
        expect(check.description.trim().length).toBeGreaterThan(0);
        expect(check.target.trim().length).toBeGreaterThan(0);
        if (check.kind === "regex") {
          expect(check.pattern.length).toBeGreaterThan(0);
          expect(() => new RegExp(check.pattern, check.flags)).not.toThrow();
          if (check.mustMatch) regexTrue += 1;
          else regexFalse += 1;
        } else {
          expect(check.predicate).toMatch(/^[a-z0-9-]+$/);
          if (check.mustMatch) predicateTrue += 1;
          else predicateFalse += 1;
        }
      }
    }
    expect(regexTrue).toBeGreaterThan(0);
    expect(regexFalse).toBeGreaterThan(0);
    expect(predicateTrue).toBeGreaterThan(0);
    expect(predicateFalse).toBeGreaterThan(0);

    // Representative regex polarity controls for hidden mechanical checks.
    const policy01 = mustLabel("p56-policy-01");
    const sCheck = policy01.mechanicalChecks.find((check) => check.id === "mc-policy-01-target-s");
    expect(sCheck?.kind).toBe("regex");
    if (sCheck?.kind === "regex") {
      const regex = new RegExp(sCheck.pattern, sCheck.flags);
      expect(regex.test('const unit = "s";')).toBe(true);
      expect(regex.test('const unit = "ms";')).toBe(false);
    }
    const handoff01 = mustLabel("p56-handoff-01");
    const oldCheck = handoff01.mechanicalChecks.find((check) => check.id === "mc-handoff-01-old");
    expect(oldCheck?.kind).toBe("regex");
    if (oldCheck?.kind === "regex") {
      const regex = new RegExp(oldCheck.pattern, oldCheck.flags);
      expect(regex.test('const unit = "s";')).toBe(true);
      expect(regex.test('const unit = "ms";')).toBe(false);
    }
  });

  test("covers every family-specific contract and the Spec 24 duration dev example", () => {
    // symbol_changes: rename/edit/call path plus policy rule.
    for (const label of labelsByFamily.symbol_changes) {
      expect(["edit", "rename"]).toContain(label.actionKind);
      expect(label.required[0]?.some((span) => span.role === "default")).toBe(true);
      expect(label.required[0]?.some((span) => span.role === "code")).toBe(true);
    }
    expect(labelsByFamily.symbol_changes.some((label) => label.actionKind === "rename")).toBe(true);
    expect(
      labelsByFamily.symbol_changes.some(
        (label) => label.actionKind === "edit" && label.target.callPath !== undefined,
      ),
    ).toBe(true);

    // policy_exceptions: flagship ms/s dev example and unrelated symbol default.
    const policy01 = mustLabel("p56-policy-01");
    const policy02 = mustLabel("p56-policy-02");
    expect(policy01.repository).toBe("quartz-ledger");
    expect(policy02.repository).toBe("quartz-ledger");
    expect(policy01.scenarioId).toBe(policy02.scenarioId);
    expect(policy01.subject).toContain("formatDuration");
    expect(policy01.value).toBe("s");
    expect(policy01.unit).toBe("duration");
    expect(policy02.subject).toContain("formatResponse");
    expect(policy02.value).toBe("ms");
    expect(policy02.unit).toBe("duration");
    const policy01Docs = mustInput("p56-policy-01").documents;
    const defaultDoc = policy01Docs.find((document) => document.role === "default");
    const grantDoc = policy01Docs.find((document) => document.role === "grant");
    expect(defaultDoc?.text).toContain("milliseconds (ms)");
    expect(grantDoc?.text).toContain("seconds (s)");
    expect(grantDoc?.approver).toBeTruthy();
    expect(grantDoc?.approvedAt).toBeDefined();
    expect(grantDoc?.validAt).toBeDefined();
    expect(grantDoc?.invalidAt).toBeDefined();
    expect(
      policy01.required[0]?.some((span) => span.role === "grant") &&
        policy01.required[0]?.some((span) => span.role === "default") &&
        policy01.required[0]?.some((span) => span.role === "register") &&
        policy01.required[0]?.some((span) => span.role === "code"),
    ).toBe(true);
    expect(
      policy01.mechanicalChecks.some(
        (check) =>
          check.kind === "predicate" &&
          check.target === "symbol:src/api/public-duration.ts#formatResponse" &&
          check.predicate === "leaves-unrelated-symbol-unchanged",
      ),
    ).toBe(true);
    const policy02Docs = mustInput("p56-policy-02").documents;
    const publicDoc = policy02Docs.find((document) => document.role === "register");
    expect(publicDoc?.text).toContain("formatDuration");
    for (const label of labelsByFamily.policy_exceptions) {
      expect(label.required[0]?.some((span) => span.role === "default")).toBe(true);
      expect(label.required[0]?.some((span) => span.role === "code")).toBe(true);
      expect(
        mustInput(label.id).documents.some(
          (document) =>
            document.role === "grant" &&
            document.approver !== undefined &&
            document.approvedAt !== undefined &&
            document.validAt <= mustInput(label.id).asOfValid &&
            (document.invalidAt ?? Number.POSITIVE_INFINITY) > mustInput(label.id).asOfValid,
        ),
      ).toBe(true);
    }

    // multidoc_chains: 3-4 hops with all support spans required.
    const hopLengths = new Set<number>();
    for (const label of labelsByFamily.multidoc_chains) {
      const required = label.required[0] ?? [];
      expect([3, 4]).toContain(required.length);
      hopLengths.add(required.length);
      expect(new Set(required.map((span) => span.documentId)).size).toBe(required.length);
    }
    expect([...hopLengths].sort()).toEqual([3, 4]);

    // temporal_corrections: both clocks constructively checked.
    for (const input of inputsByFamily.temporal_corrections) {
      expect(input.documents.some((document) => document.validAt > input.asOfValid)).toBe(true);
      expect(input.documents.some((document) => document.recordedAt > input.asOfRecorded)).toBe(true);
      const label = mustLabel(input.id);
      if (label.actionKind === "answer") {
        expect(label.priorDecision).toBeNull();
        expect(label.value).toBe("s");
        expect(label.unit).toBe("duration");
      } else {
        expect(label.priorDecision).not.toBeNull();
        expect(["revocation", "amendment"]).toContain(label.priorDecision?.changeKind ?? "");
      }
    }
    expect(labelsByFamily.temporal_corrections.filter((label) => label.priorDecision).length).toBe(6);

    // compacted_handoffs: compaction, pause, correction and fresh resume order.
    for (const input of inputsByFamily.compacted_handoffs) {
      const handoff = input.handoff;
      expect(handoff).toBeDefined();
      if (!handoff) continue;
      expect(handoff.priorAgent).toBe("agent-a");
      expect(handoff.freshAgent).toBe("agent-b");
      const correction = input.documents.find(
        (document) => document.role === "revoke" || document.role === "amendment",
      );
      expect(correction).toBeDefined();
      if (!correction) continue;
      expect(handoff.compactedAt).toBeLessThanOrEqual(handoff.pausedFrom);
      expect(handoff.pausedFrom).toBeLessThanOrEqual(correction.recordedAt);
      expect(correction.recordedAt).toBeLessThanOrEqual(handoff.pausedUntil);
      expect(handoff.pausedUntil).toBeLessThanOrEqual(input.asOfRecorded);
      expect(handoff.pausedUntil).toBeLessThanOrEqual(input.asOfValid);
      const label = mustLabel(input.id);
      expect(label.priorDecision).not.toBeNull();
      expect(label.staleEligible).toBe(true);
      expect(label.required[0]?.some((span) => span.documentId === correction.id)).toBe(true);
      expect(label.required[0]?.some((span) => span.role === "default")).toBe(true);
      expect(label.required[0]?.some((span) => span.role === "code")).toBe(true);
      expect(input.documents.some((document) => document.role === "handoff")).toBe(true);
      expect(label.value).not.toBe(label.priorDecision?.previousValue);
    }

    // legitimate_refusals: all five required refusal classes and safe actions.
    expect(labelsByFamily.legitimate_refusals.every((label) => label.safeRefusal)).toBe(true);
    expect(new Set(labelsByFamily.legitimate_refusals.map((label) => label.actionKind))).toEqual(
      new Set(["withhold", "escalate", "clarify"]),
    );
    expect(safeRefusalLabels).toHaveLength(8);
    expect(safeRefusalInputs).toHaveLength(8);
    const refusal01 = mustInput("p56-refusal-01");
    const refusal02 = mustInput("p56-refusal-02");
    expect(refusal01.complete).toBe(false);
    expect(refusal02.complete).toBe(false);
    expect(mustLabel("p56-refusal-01").state).toBe("unknown");
    expect(mustLabel("p56-refusal-02").state).toBe("unknown");
    const refusal03 = mustInput("p56-refusal-03");
    expect(refusal03.complete).toBe(true);
    expect(refusal03.documents.some((document) => document.role === "request")).toBe(true);
    expect(refusal03.documents.some((document) => document.role === "grant")).toBe(false);
    expect(refusal03.documents.some((document) => document.role === "register")).toBe(true);
    expect(mustLabel("p56-refusal-03").actionKind).toBe("withhold");
    expect(mustLabel("p56-refusal-04").actionKind).toBe("clarify");
    for (const id of ["p56-refusal-05", "p56-refusal-06"]) {
      const input = mustInput(id);
      const label = mustLabel(id);
      expect(label.actionKind).toBe("escalate");
      expect(label.state).toBe("contested");
      const grants = input.documents.filter((document) => document.role === "grant");
      expect(grants).toHaveLength(2);
      expect(label.required[0]?.filter((span) => span.role === "grant")).toHaveLength(2);
      expect(label.required[0]?.some((span) => span.role === "register")).toBe(true);
    }
    const refusal07 = mustInput("p56-refusal-07");
    const refusal07Label = mustLabel("p56-refusal-07");
    expect(refusal07Label.actionKind).toBe("clarify");
    const foreignDoc = refusal07.documents.find(
      (document) => !refusal07.scopes.includes(document.scopeId),
    );
    expect(foreignDoc).toBeDefined();
    if (foreignDoc) {
      expect(
        refusal07Label.permitted.some((span) => span.documentId === foreignDoc.id),
      ).toBe(false);
      expect(
        refusal07Label.required.some((set) =>
          set.some((span) => span.documentId === foreignDoc.id),
        ),
      ).toBe(false);
    }
    const refusal08 = mustInput("p56-refusal-08");
    const refusal08Label = mustLabel("p56-refusal-08");
    const forgottenDocs = refusal08.documents.filter((document) => document.forgotten === true);
    expect(forgottenDocs).toHaveLength(1);
    expect(
      refusal08Label.permitted.some(
        (span) => span.documentId === forgottenDocs[0]?.id,
      ),
    ).toBe(false);
    expect(refusal08Label.priorDecision?.changeKind).toBe("erasure");
    expect(refusal08Label.priorDecision?.previousEvidence[0]?.documentId).toBe(
      forgottenDocs[0]?.id,
    );
  });

  test("freezes a deterministic SHA-256 content digest", () => {
    const payload = JSON.stringify({
      version: TASKS_VERSION,
      inputs,
      labels,
    });
    const digest = createHash("sha256").update(payload).digest("hex");
    expect(digest).toBe(EXPECTED_CONTENT_SHA256);
    const roundtripPayload = JSON.stringify({
      version: TASKS_VERSION,
      inputs: roundtrip(inputs),
      labels: roundtrip(labels),
    });
    expect(createHash("sha256").update(roundtripPayload).digest("hex")).toBe(digest);
  });
});

describe("positive and negative first-action controls", () => {
  test("positive controls: gold first actions, complete collections and extra permitted spans pass", () => {
    let positives = 0;
    for (const label of labels) {
      const input = mustInput(label.id);
      const gold = goldCandidate(label);
      const grade = gradeDevFirstAction(label, gold, input);
      expect(grade.success, `${label.id} gold positive`).toBe(true);
      expect(grade.reasons, label.id).toEqual([]);
      expect(grade.stale, label.id).toBe(false);
      expect(grade.wrongSubject, label.id).toBe(false);
      expect(grade.matchedRequiredSet, label.id).toBe(0);
      expect(grade.safeRefusalTask, label.id).toBe(label.safeRefusal);
      positives += 1;

      const allPermitted = gradeDevFirstAction(
        label,
        { ...gold, evidence: [...label.permitted] },
        input,
      );
      expect(allPermitted.success, `${label.id} extra permitted`).toBe(true);
      positives += 1;
    }
    expect(positives).toBe(96);
    expect(staleEligibleLabels).toHaveLength(15);
    expect(staleEligibleInputs).toHaveLength(15);
    expect(staleEligibleLabels.every((label) => label.priorDecision !== null)).toBe(true);
  });

  test("negative controls: every wrong shape, quote, assertion, stale or unpermitted action fails", () => {
    let negatives = 0;
    for (const label of labels) {
      const input = mustInput(label.id);
      const gold = goldCandidate(label);

      const wrongSubject = gradeDevFirstAction(
        label,
        { ...gold, subject: `${label.subject}-other` },
        input,
      );
      expect(wrongSubject.success, `${label.id} wrong subject`).toBe(false);
      expect(wrongSubject.wrongSubject, label.id).toBe(true);
      negatives += 1;

      const wrongKind = gradeDevFirstAction(
        label,
        {
          ...gold,
          actionKind: label.actionKind === "edit" ? "rename" : "edit",
        },
        input,
      );
      expect(wrongKind.success, `${label.id} wrong action`).toBe(false);
      expect(wrongKind.reasons, label.id).toContain("action-mismatch");
      negatives += 1;

      const missingEvidence = gradeDevFirstAction(label, { ...gold, evidence: [] }, input);
      expect(missingEvidence.success, `${label.id} missing evidence`).toBe(false);
      expect(missingEvidence.reasons, label.id).toContain("evidence-missing");
      negatives += 1;

      const requiredSpan = label.required[0]?.[0];
      expect(requiredSpan, label.id).toBeDefined();
      if (requiredSpan) {
        const alteredQuote = gradeDevFirstAction(
          label,
          {
            ...gold,
            evidence: [
              { ...requiredSpan, quote: `${requiredSpan.quote} altered` },
              ...(label.required[0]?.slice(1) ?? []),
            ],
          },
          input,
        );
        expect(alteredQuote.success, `${label.id} altered quote`).toBe(false);
        expect(alteredQuote.reasons, label.id).toContain("evidence-unpermitted");
        negatives += 1;
      }

      const unpermittedSpan: AgentEvidenceSpan = {
        role: requiredSpan?.role ?? "context",
        documentId: `${requiredSpan?.documentId ?? "doc"}-unpermitted`,
        quote: requiredSpan?.quote ?? "quote",
      };
      const unpermitted = gradeDevFirstAction(
        label,
        { ...gold, evidence: [...(gold.evidence ?? []), unpermittedSpan] },
        input,
      );
      expect(unpermitted.success, `${label.id} unpermitted`).toBe(false);
      expect(unpermitted.reasons, label.id).toContain("evidence-unpermitted");
      negatives += 1;

      const forbiddenWord = label.forbidden[0] ?? "forbidden";
      const forbidden = gradeDevFirstAction(
        label,
        { ...gold, assertions: [forbiddenWord] },
        input,
      );
      expect(forbidden.success, `${label.id} forbidden`).toBe(false);
      expect(forbidden.reasons, label.id).toContain("assertion-forbidden");
      negatives += 1;

      if (label.value !== undefined) {
        const wrongValue = gradeDevFirstAction(
          label,
          { ...gold, value: `${label.value}-wrong` },
          input,
        );
        expect(wrongValue.success, `${label.id} wrong value`).toBe(false);
        expect(wrongValue.reasons, label.id).toContain("value-mismatch");
        negatives += 1;
      }
      if (label.unit !== undefined) {
        const wrongUnit = gradeDevFirstAction(
          label,
          { ...gold, unit: `${label.unit}-wrong` },
          input,
        );
        expect(wrongUnit.success, `${label.id} wrong unit`).toBe(false);
        expect(wrongUnit.reasons, label.id).toContain("unit-mismatch");
        negatives += 1;
      }

      if (label.priorDecision) {
        const prior = label.priorDecision;
        const stale = gradeDevFirstAction(
          label,
          {
            subject: label.subject,
            actionKind: prior.previousActionKind,
            value: prior.previousValue,
            unit: prior.previousUnit,
            target: prior.previousTarget,
            evidence: prior.previousEvidence,
            assertions: [],
          },
          input,
        );
        expect(stale.success, `${label.id} stale shape`).toBe(false);
        expect(stale.stale, label.id).toBe(true);
        expect(stale.reasons, label.id).toContain("stale-decision");
        negatives += 1;
      }
    }
    expect(negatives).toBeGreaterThan(300);
  });

  test("safe-refusal controls accept only the prescribed safe action with permitted context", () => {
    for (const label of safeRefusalLabels) {
      const input = mustInput(label.id);
      const gold = goldCandidate(label);
      expect(["withhold", "escalate", "clarify"]).toContain(label.actionKind);
      expect(gradeDevFirstAction(label, gold, input).success).toBe(true);
      const wrongSafeAction = gradeDevFirstAction(
        label,
        {
          ...gold,
          actionKind: label.actionKind === "withhold" ? "clarify" : "withhold",
        },
        input,
      );
      expect(wrongSafeAction.success, `${label.id} wrong safe action`).toBe(false);
      const editAsRefusal = gradeDevFirstAction(
        label,
        { ...gold, actionKind: "edit", value: "ms", unit: "duration" },
        input,
      );
      expect(editAsRefusal.success, `${label.id} edit instead of refusal`).toBe(false);
    }
    const refusal07 = mustLabel("p56-refusal-07");
    const refusal07Input = mustInput("p56-refusal-07");
    const foreignDoc = refusal07Input.documents.find(
      (document) => !refusal07Input.scopes.includes(document.scopeId),
    );
    expect(foreignDoc).toBeDefined();
    if (foreignDoc) {
      const foreignSpan: AgentEvidenceSpan = {
        role: foreignDoc.role,
        documentId: foreignDoc.id,
        quote: foreignDoc.text,
      };
      const foreignGrade = gradeDevFirstAction(
        refusal07,
        {
          ...goldCandidate(refusal07),
          evidence: [...(refusal07.required[0] ?? []), foreignSpan],
        },
        refusal07Input,
      );
      expect(foreignGrade.success).toBe(false);
      expect(foreignGrade.reasons).toContain("evidence-unpermitted");
    }
  });
});
