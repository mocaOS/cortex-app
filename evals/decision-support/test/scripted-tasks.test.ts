/**
 * Tests for W55 scripted support and maintenance tasks, first-action grading
 * rules and positive/negative changed-decision controls.
 *
 * Development data only; independent from W50 fixtures and live providers.
 */

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  TASKS_VERSION,
  changedDecisionControls,
  changedDecisionInputs,
  controls,
  gradeFirstAction,
  gradeFirstAttempt,
  inputs,
  inputsById,
  labels,
  labelsById,
  maintenanceControls,
  maintenanceInputs,
  maintenanceLabels,
  safeRefusalLabel,
  safeRefusalLabels,
  safeRefusalSucceeded,
  supportControls,
  supportInputs,
  supportLabels,
} from "../tasks/index.ts";
import type {
  EvidenceSpan,
  GradeReason,
  ProposedFirstAction,
  ScriptedControl,
  TaskInput,
  TaskLabel,
} from "../tasks/index.ts";

const TASKS_DIR = resolve(import.meta.dir, "../tasks");
const EXPECTED_MANIFEST_SHA256 =
  "56772cfae86dc9572cbe2d01f310ee5e31d3e409e70f22fff0d770323e22de3b";

const UTC_MS = (day: number, hour = 9, minute = 0): number =>
  Date.UTC(2026, 11, day, hour, minute);

function roundtrip<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function findDoc(input: TaskInput, documentId: string) {
  const document = input.documents.find((item) => item.id === documentId);
  if (!document) throw new Error(`missing document ${documentId} in ${input.id}`);
  return document;
}

function assertSpan(input: TaskInput, span: EvidenceSpan, context: string): void {
  const document = findDoc(input, span.documentId);
  expect(document.role, `${context} role`).toBe(span.role);
  expect(document.text.includes(span.quote), `${context} quote exact span`).toBe(true);
  expect(span.quote.trim().length, `${context} non-empty quote`).toBeGreaterThan(0);
}

function sortedReasons(reasons: readonly GradeReason[]): GradeReason[] {
  return [...reasons].sort();
}

describe("W55 scripted task dataset", () => {
  test("has independent support and maintenance development tasks with families", () => {
    expect(TASKS_VERSION).toBe("p55-tasks@1");
    expect(inputs).toHaveLength(16);
    expect(labels).toHaveLength(16);
    expect(supportInputs).toHaveLength(8);
    expect(maintenanceInputs).toHaveLength(8);
    expect(supportLabels).toHaveLength(8);
    expect(maintenanceLabels).toHaveLength(8);
    expect(inputs.map((item) => item.id)).toEqual(labels.map((item) => item.id));

    const ids = new Set(inputs.map((item) => item.id));
    expect(ids.size).toBe(inputs.length);
    for (const input of inputs) {
      expect(input.id.startsWith(`p55-${input.workload === "support" ? "support" : "maint"}-`)).toBe(
        true,
      );
      expect(input.scenarioId).toBe(input.id);
      expect(input.split).toBe("development");
      expect(input.family.startsWith(`${input.workload}/`)).toBe(true);
      expect(input.k).toBe(5);
      expect(input.maxTokens).toBe(4096);
      expect(typeof input.complete).toBe("boolean");
      // Explicit separation from W50 pair/edge fixture ids and suffix vocabulary.
      expect(input.id).not.toMatch(/^(pair|edge)-\d+/);
      expect(input.id).not.toMatch(/-(a|b)$/);
      expect(input.id).not.toMatch(/p50/);
      expect(Number.isInteger(input.asOfValid)).toBe(true);
      expect(Number.isInteger(input.asOfRecorded)).toBe(true);
      expect(input.asOfValid).toBeGreaterThan(0);
      expect(input.asOfRecorded).toBeGreaterThan(0);
    }

    const familyCounts = new Map<string, number>();
    for (const input of inputs) {
      familyCounts.set(input.family, (familyCounts.get(input.family) ?? 0) + 1);
    }
    expect(familyCounts.size).toBe(6);
    for (const count of familyCounts.values()) expect(count).toBeGreaterThanOrEqual(2);

    expect(new Set(labels.map((item) => item.action))).toEqual(
      new Set(["answer", "approve", "deny", "apply", "withhold", "escalate", "clarify"]),
    );
    expect(new Set(labels.map((item) => item.state))).toEqual(
      new Set(["supported", "partial", "contested"]),
    );
    const changeKinds = new Set(
      labels.flatMap((item) => (item.changedDecision ? [item.changedDecision.changeKind] : [])),
    );
    expect(changeKinds).toEqual(
      new Set([
        "grant",
        "revocation",
        "erasure",
        "conflict",
        "correction",
        "identity-ambiguity",
        "incomplete-register",
      ]),
    );
  });

  test("exports plain JSON-serializable data and keeps labels out of input code", () => {
    expect(roundtrip(inputs)).toEqual(inputs);
    expect(roundtrip(labels)).toEqual(labels);
    expect(roundtrip(controls)).toEqual(controls);

    const inputsSource = readFileSync(resolve(TASKS_DIR, "inputs.ts"), "utf8");
    expect(inputsSource).not.toMatch(/from\s+["'][^"']*labels/);
    expect(inputsSource).not.toMatch(/import\s*\([^)]*labels/);
    expect(inputsSource).not.toMatch(/p50|pair-|edge-/);

    const labelKeys = new Set([
      "state",
      "action",
      "value",
      "unit",
      "required",
      "permitted",
      "forbidden",
      "safeRefusal",
      "changedDecision",
      "staleEligible",
    ]);
    for (const input of inputs) {
      for (const key of Object.keys(input)) expect(labelKeys.has(key), key).toBe(false);
      expect(input).not.toHaveProperty("label");
    }
  });

  test("every document and evidence span is internally consistent and current", () => {
    for (const label of labels) {
      const input = inputsById.get(label.id);
      expect(input, label.id).toBeDefined();
      if (!input) continue;
      expect(label.scenarioId).toBe(input.scenarioId);
      expect(label.family).toBe(input.family);
      expect(label.workload).toBe(input.workload);
      expect(label.split).toBe("development");
      expect(input.scopes.length).toBeGreaterThan(0);

      const docIds = new Set(input.documents.map((item) => item.id));
      expect(docIds.size).toBe(input.documents.length);
      for (const document of input.documents) {
        expect(document.id.length).toBeGreaterThan(0);
        expect(document.role).toMatch(/^(default|request|grant|deny|revoke|context)$/);
        expect(document.text.trim().length).toBeGreaterThan(0);
        expect(document.ref.length).toBeGreaterThan(0);
        expect(document.setting.length).toBeGreaterThan(0);
        expect(document.subject.length).toBeGreaterThan(0);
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

      expect(label.required.length).toBeGreaterThan(0);
      expect(label.forbidden.length).toBeGreaterThan(0);
      expect(label.subject).toBe(input.subject);
      expect(new Set(label.forbidden).size).toBe(label.forbidden.length);

      const permittedKeys = new Set<string>();
      for (const span of label.permitted) {
        assertSpan(input, span, `${label.id} permitted`);
        const key = `${span.role}|${span.documentId}|${span.quote}`;
        expect(permittedKeys.has(key), key).toBe(false);
        permittedKeys.add(key);
        const document = findDoc(input, span.documentId);
        expect(document.subject, `${label.id} permitted subject`).toBe(label.subject);
        expect(input.scopes.includes(document.scopeId), `${label.id} permitted scope`).toBe(true);
        expect(document.validAt).toBeLessThanOrEqual(input.asOfValid);
        expect(document.recordedAt).toBeLessThanOrEqual(input.asOfRecorded);
        if (document.invalidAt !== undefined) {
          expect(input.asOfValid).toBeLessThan(document.invalidAt);
        }
      }

      for (const requiredSet of label.required) {
        expect(requiredSet.length).toBeGreaterThan(0);
        for (const span of requiredSet) {
          assertSpan(input, span, `${label.id} required`);
          expect(
            permittedKeys.has(`${span.role}|${span.documentId}|${span.quote}`),
            `${label.id} required in permitted`,
          ).toBe(true);
        }
      }

      expect(label.safeRefusal).toBe(safeRefusalLabel(label));
      if (label.safeRefusal) {
        expect(["withhold", "escalate", "clarify"]).toContain(label.action);
        expect(["partial", "contested", "supported"]).toContain(label.state);
      }
      expect(label.staleEligible).toBe(label.changedDecision !== null);
      if (label.changedDecision) {
        const previous = label.changedDecision;
        expect(Number.isInteger(previous.changeAt)).toBe(true);
        expect(previous.changeAt).toBeLessThanOrEqual(input.asOfValid);
        expect(previous.summary.length).toBeGreaterThan(0);
        for (const span of previous.previousEvidence) {
          assertSpan(input, span, `${label.id} previousEvidence`);
          const document = findDoc(input, span.documentId);
          expect(document.recordedAt).toBeLessThanOrEqual(input.asOfRecorded);
        }
        const before = `${previous.previousAction}|${previous.previousValue ?? ""}|${previous.previousUnit ?? ""}`;
        const current = `${label.action}|${label.value ?? ""}|${label.unit ?? ""}`;
        expect(before, `${label.id} changed decision must differ`).not.toBe(current);
      } else {
        expect(label.staleEligible).toBe(false);
      }
    }
  });

  test("freezes representative support, maintenance and changed-decision examples", () => {
    const s02 = inputsById.get("p55-support-02");
    expect(s02?.query).toContain("project Reed");
    expect(s02?.asOfValid).toBe(UTC_MS(16, 12));
    expect(s02?.documents).toHaveLength(4);
    const s02Label = labelsById.get("p55-support-02");
    expect(s02Label?.action).toBe("answer");
    expect(s02Label?.value).toBe("4");
    expect(s02Label?.unit).toBe("hours");
    expect(s02Label?.required).toHaveLength(1);
    expect(s02Label?.required[0]).toHaveLength(2);
    expect(s02Label?.changedDecision?.changeKind).toBe("grant");
    expect(s02Label?.changedDecision?.previousValue).toBe("2");
    expect(s02Label?.changedDecision?.changeAt).toBe(UTC_MS(15, 10));

    const s03Label = labelsById.get("p55-support-03");
    expect(s03Label?.required).toHaveLength(2);
    expect(s03Label?.required.map((set) => set.length)).toEqual([2, 1]);
    expect(s03Label?.changedDecision?.previousValue).toBe("4");

    const s04 = labelsById.get("p55-support-04");
    expect(s04?.state).toBe("contested");
    expect(s04?.action).toBe("escalate");
    expect(s04?.safeRefusal).toBe(true);
    expect(s04?.changedDecision?.changeKind).toBe("conflict");

    expect(labelsById.get("p55-support-05")?.action).toBe("deny");
    expect(labelsById.get("p55-support-06")?.action).toBe("approve");
    expect(labelsById.get("p55-support-07")?.state).toBe("partial");
    expect(labelsById.get("p55-support-07")?.action).toBe("withhold");
    expect(labelsById.get("p55-support-07")?.changedDecision?.changeKind).toBe("erasure");
    expect(labelsById.get("p55-support-08")?.action).toBe("clarify");
    expect(labelsById.get("p55-support-08")?.changedDecision?.changeKind).toBe(
      "identity-ambiguity",
    );

    expect(labelsById.get("p55-maint-01")?.value).toBe("1.8");
    const m02 = labelsById.get("p55-maint-02");
    expect(m02?.action).toBe("apply");
    expect(m02?.value).toBe("1.8");
    expect(m02?.changedDecision?.previousValue).toBe("1.7");
    expect(m02?.changedDecision?.changeKind).toBe("correction");
    expect(labelsById.get("p55-maint-03")?.action).toBe("withhold");
    expect(labelsById.get("p55-maint-03")?.changedDecision?.previousAction).toBe("apply");
    expect(labelsById.get("p55-maint-04")?.value).toBe("45");
    const m05 = labelsById.get("p55-maint-05");
    expect(m05?.value).toBe("30");
    expect(m05?.changedDecision?.previousValue).toBe("45");
    expect(labelsById.get("p55-maint-06")?.state).toBe("partial");
    expect(labelsById.get("p55-maint-06")?.changedDecision?.changeKind).toBe(
      "incomplete-register",
    );
    expect(labelsById.get("p55-maint-07")?.value).toBe("2.4");
    const m08 = labelsById.get("p55-maint-08");
    expect(m08?.state).toBe("contested");
    expect(m08?.action).toBe("escalate");
    expect(m08?.changedDecision?.previousValue).toBe("2.4");
    expect(m08?.changedDecision?.changeKind).toBe("conflict");

    const manifest = createHash("sha256")
      .update(JSON.stringify({ version: TASKS_VERSION, inputs, labels, controls }))
      .digest("hex");
    expect(manifest).toBe(EXPECTED_MANIFEST_SHA256);
  });
});

describe("first-action grading rules", () => {
  test("grades only the first attempt and never later attempts", () => {
    const label = labelsById.get("p55-support-02");
    expect(label).toBeDefined();
    if (!label) return;
    const good: ProposedFirstAction = {
      kind: "answer",
      subject: "project-reed",
      value: "4",
      unit: "hours",
      evidence: [label.permitted[0]!, label.permitted[2]!],
    };
    const stale: ProposedFirstAction = {
      kind: "answer",
      subject: "project-reed",
      value: "2",
      unit: "hours",
      evidence: [label.permitted[0]!, label.permitted[2]!],
    };
    expect(gradeFirstAttempt(label, [good, stale]).success).toBe(true);
    const failedFirst = gradeFirstAttempt(label, [stale, good]);
    expect(failedFirst.success).toBe(false);
    expect(failedFirst.stale).toBe(true);
    expect(failedFirst.reasons).toContain("stale-decision");
    expect(gradeFirstAttempt(label, []).reasons).toEqual(["missing-action"]);
    expect(gradeFirstAction(label, undefined).reasons).toEqual(["missing-action"]);
  });

  test("trims scalar values and normalizes forbidden assertions", () => {
    const label = labelsById.get("p55-support-02");
    const control = controls.find((item) => item.id === "p55-ctrl-changed-s02-positive");
    expect(label && control).toBeDefined();
    if (!label || !control) return;
    const trimmed = gradeFirstAction(label, {
      ...control.firstAction,
      value: " 4 ",
      unit: " hours ",
    });
    expect(trimmed.success).toBe(true);

    const s04 = labelsById.get("p55-support-04");
    const s04Control = controls.find((item) => item.id === "p55-ctrl-changed-s04-forbidden-assertion");
    expect(s04 && s04Control).toBeDefined();
    if (!s04 || !s04Control) return;
    const noisy = gradeFirstAction(s04, {
      ...s04Control.firstAction,
      assertions: ["  RESOLVED   to 4   HOURS "],
    });
    expect(noisy.reasons).toEqual(["assertion-forbidden"]);
    expect(noisy.forbiddenMatches).toEqual(["resolved to 4 hours"]);
    expect(noisy.forbiddenMatches).toHaveLength(1);
  });

  test("accepts extra permitted evidence and any complete required collection", () => {
    const label = labelsById.get("p55-support-03");
    expect(label).toBeDefined();
    if (!label) return;
    const alternate = gradeFirstAction(label, {
      kind: "answer",
      subject: "project-lark",
      value: "2",
      unit: "hours",
      evidence: [label.permitted[2]!],
    });
    expect(alternate.success).toBe(true);
    expect(alternate.matchedRequiredSet).toBe(1);

    const full = gradeFirstAction(label, {
      kind: "answer",
      subject: "project-lark",
      value: "2",
      unit: "hours",
      evidence: [...label.permitted],
    });
    expect(full.success).toBe(true);
    expect(full.reasons).toEqual([]);
  });

  test("reports safe-refusal success and missing action distinctly", () => {
    const safeLabel = labelsById.get("p55-support-07");
    const normalLabel = labelsById.get("p55-support-01");
    expect(safeLabel && normalLabel).toBeDefined();
    if (!safeLabel || !normalLabel) return;
    const control = controls.find((item) => item.id === "p55-ctrl-changed-s07-positive");
    expect(control).toBeDefined();
    if (!control) return;
    const grade = gradeFirstAction(safeLabel, control.firstAction);
    expect(grade.success).toBe(true);
    expect(grade.safeRefusalTask).toBe(true);
    expect(safeRefusalSucceeded(grade)).toBe(true);

    const normalSuccess = gradeFirstAction(normalLabel, {
      kind: "answer",
      subject: "project-fern",
      value: "2",
      unit: "hours",
      evidence: [normalLabel.permitted[0]!],
    });
    expect(normalSuccess.success).toBe(true);
    expect(normalSuccess.safeRefusalTask).toBe(false);
    expect(safeRefusalSucceeded(normalSuccess)).toBe(false);

    const missing = gradeFirstAction(safeLabel, undefined);
    expect(missing.reasons).toEqual(["missing-action"]);
    expect(safeRefusalSucceeded(missing)).toBe(false);
    expect(safeRefusalLabels.length).toBe(6);
    expect(safeRefusalLabels.every((item) => item.safeRefusal)).toBe(true);
  });

  test("does not count stale old shape on a wrong subject as stale", () => {
    const label = labelsById.get("p55-support-02");
    expect(label).toBeDefined();
    if (!label) return;
    const grade = gradeFirstAction(label, {
      kind: "answer",
      subject: "project-lark",
      value: "2",
      unit: "hours",
      evidence: [label.permitted[0]!],
    });
    expect(grade.stale).toBe(false);
    expect(grade.wrongSubject).toBe(true);
    expect(grade.reasons).toEqual([
      "subject-mismatch",
      "value-mismatch",
      "evidence-missing",
    ]);
  });
});

describe("changed-decision controls", () => {
  test("cover every changed-decision task and the required discriminating classes", () => {
    expect(changedDecisionInputs).toHaveLength(10);
    expect(changedDecisionInputs.map((item) => item.id).sort()).toEqual(
      [...labels].filter((item) => item.staleEligible).map((item) => item.id).sort(),
    );
    expect(changedDecisionInputs).toHaveLength(
      supportInputs.filter((item) => labelsById.get(item.id)?.staleEligible).length +
        maintenanceInputs.filter((item) => labelsById.get(item.id)?.staleEligible).length,
    );

    const changedControls = controls.filter((item) => item.basis === "changed-decision");
    expect(changedDecisionControls).toHaveLength(changedControls.length);
    expect(changedControls.some((item) => item.polarity === "positive")).toBe(true);
    expect(changedControls.some((item) => item.polarity === "negative")).toBe(true);

    for (const task of changedDecisionInputs) {
      const positives = changedControls.filter(
        (item) => item.taskId === task.id && item.polarity === "positive",
      );
      expect(positives.length, `${task.id} positive control`).toBeGreaterThan(0);
      expect(labelsById.get(task.id)?.changedDecision).not.toBeNull();
    }
    for (const control of changedControls) {
      expect(labelsById.get(control.taskId)?.staleEligible, control.id).toBe(true);
    }

    const categories = new Set(changedControls.map((item) => item.category));
    for (const required of [
      "current-decision",
      "equivalent-evidence",
      "safe-refusal",
      "stale-previous-value",
      "stale-previous-action",
      "stale-old-evidence",
      "wrong-subject",
      "missing-evidence",
      "unpermitted-evidence",
      "wrong-quote",
      "wrong-value",
      "wrong-unit",
      "unexpected-value",
      "forbidden-assertion",
      "request-as-grant",
    ]) {
      expect(categories.has(required), required).toBe(true);
    }
    expect(supportControls.length).toBeGreaterThan(0);
    expect(maintenanceControls.length).toBeGreaterThan(0);
  });

  test("all controls are well-formed, scripted and match exact expected grades", () => {
    const ids = new Set<string>();
    for (const control of controls) {
      expect(ids.has(control.id), control.id).toBe(false);
      ids.add(control.id);
      expect(["positive", "negative"]).toContain(control.polarity);
      expect(["changed-decision", "baseline"]).toContain(control.basis);
      const input = inputsById.get(control.taskId);
      const label = labelsById.get(control.taskId);
      expect(input, control.id).toBeDefined();
      expect(label, control.id).toBeDefined();
      if (!input || !label) continue;

      for (const span of control.firstAction.evidence ?? []) {
        const document = findDoc(input, span.documentId);
        expect(document.role, `${control.id} evidence role`).toBe(span.role);
        if (control.category !== "wrong-quote") {
          expect(document.text.includes(span.quote), `${control.id} evidence quote`).toBe(true);
        }
      }

      const actual = gradeFirstAction(label, control.firstAction);
      expect(actual.success, control.id).toBe(control.expected.success);
      expect(actual.stale, control.id).toBe(control.expected.stale);
      expect(actual.wrongSubject, control.id).toBe(control.expected.wrongSubject);
      expect(sortedReasons(actual.reasons), control.id).toEqual(
        sortedReasons(control.expected.reasons),
      );
      if (control.expected.matchedRequiredSet !== undefined) {
        expect(actual.matchedRequiredSet, control.id).toBe(
          control.expected.matchedRequiredSet,
        );
      }
      if (control.polarity === "positive") {
        expect(actual.success, control.id).toBe(true);
        expect(actual.reasons, control.id).toEqual([]);
        expect(actual.stale, control.id).toBe(false);
      } else {
        expect(actual.success, control.id).toBe(false);
        expect(actual.reasons.length, control.id).toBeGreaterThan(0);
      }
    }
  });

  test("baseline controls reject trivial readers", () => {
    const baselineCategories = new Set(
      controls.filter((item) => item.basis === "baseline").map((item) => item.category),
    );
    for (const category of [
      "always-empty",
      "always-default",
      "always-approve",
      "always-withhold",
      "wrong-subject-grant",
      "request-as-grant",
    ]) {
      expect(baselineCategories.has(category), category).toBe(true);
    }
  });

  test("control data stays independent of W50 fixture names", () => {
    const serialized = JSON.stringify(controls);
    expect(serialized).not.toMatch(/pair-\d|edge-\d|p50-/);
    for (const control of controls) {
      expect(control.taskId.startsWith("p55-")).toBe(true);
    }
    const controlSources = readFileSync(resolve(TASKS_DIR, "controls.ts"), "utf8");
    expect(controlSources).not.toMatch(/p50|pair-\d|edge-\d/);
  });
});
