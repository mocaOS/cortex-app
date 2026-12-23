import {
  DECISION_ACTIONS,
  DECISION_STATES,
  DOCUMENT_ROLES,
  type DecisionInput,
  type DecisionLabel,
  type DecisionState,
} from "./types.ts";

export interface ValidationIssue {
  path: string;
  message: string;
}

const LABEL_LIKE_INPUT_FIELDS = [
  "label",
  "labels",
  "expected",
  "expectedState",
  "expectedValue",
  "expectedAction",
  "labelState",
  "labelValue",
  "required",
  "forbidden",
  "correctAction",
] as const;

const PAIR_ID_RE = /^pair-(0[1-9]|[1-3][0-9]|40)$/;
const EDGE_ID_RE = /^edge-(0[1-9]|[1-3][0-9]|40)$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function normalizeText(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

/** True when an input object carries no label-like answer fields. */
export function isLabelFreeInput(input: unknown): boolean {
  if (!isRecord(input)) return false;
  return LABEL_LIKE_INPUT_FIELDS.every((key) => !(key in input));
}

/** True when an input source mentions the labels module or label variable. */
export function fixtureSourceLeaksLabels(source: string): boolean {
  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/[^\n]*/g, " ");
  return (
    /from\s+["'][^"']*labels(?:\.[cm]?[jt]s)?["']/.test(stripped) ||
    /\bimport\s*\([^)]*labels/.test(stripped) ||
    /\blabels\s*(?:\.|\[)/.test(stripped)
  );
}

export function validateDecisionInput(input: DecisionInput): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const push = (path: string, message: string) => issues.push({ path, message });
  if (!isRecord(input)) {
    return [{ path: "input", message: "input must be an object" }];
  }
  for (const key of LABEL_LIKE_INPUT_FIELDS) {
    if (key in input) push(`input.${key}`, "input must not carry label fields");
  }
  for (const key of [
    "id",
    "family",
    "organization",
    "template",
    "subject",
    "setting",
    "query",
  ] as const) {
    if (!isNonEmptyString(input[key])) push(`input.${key}`, "nonempty string required");
  }
  if (input.pairId !== undefined && !isNonEmptyString(input.pairId)) {
    push("input.pairId", "pairId must be a nonempty string when present");
  }
  for (const key of ["asOfValid", "asOfRecorded"] as const) {
    if (!isFiniteNumber(input[key])) push(`input.${key}`, "finite UTC millisecond required");
  }
  if (!Array.isArray(input.scopes)) {
    push("input.scopes", "array required");
  } else {
    const seen = new Set<string>();
    input.scopes.forEach((scope, index) => {
      if (!isNonEmptyString(scope)) push(`input.scopes[${index}]`, "nonempty scope required");
      else if (seen.has(scope)) push(`input.scopes[${index}]`, "duplicate scope");
      else seen.add(scope);
    });
  }
  if (typeof input.complete !== "boolean") push("input.complete", "boolean required");
  if (!Number.isInteger(input.k) || input.k <= 0) push("input.k", "positive integer required");
  if (!Number.isInteger(input.maxTokens) || input.maxTokens <= 0) {
    push("input.maxTokens", "positive integer required");
  }
  if (input.forgottenValues !== undefined) {
    if (!Array.isArray(input.forgottenValues)) {
      push("input.forgottenValues", "array required when present");
    } else {
      input.forgottenValues.forEach((value, index) => {
        if (!isNonEmptyString(value)) {
          push(`input.forgottenValues[${index}]`, "nonempty string required");
        }
      });
    }
  }
  if (!Array.isArray(input.documents)) {
    push("input.documents", "array required");
    return issues;
  }
  const docIds = new Set<string>();
  input.documents.forEach((doc, index) => {
    const path = `input.documents[${index}]`;
    if (!isRecord(doc)) {
      push(path, "document must be an object");
      return;
    }
    for (const key of ["id", "scopeId", "text", "subject", "setting", "ref"] as const) {
      if (!isNonEmptyString(doc[key])) push(`${path}.${key}`, "nonempty string required");
    }
    if (!isNonEmptyString(doc.id)) {
      // already reported
    } else if (docIds.has(doc.id)) {
      push(`${path}.id`, `duplicate document id ${doc.id}`);
    } else {
      docIds.add(doc.id);
    }
    if (!(DOCUMENT_ROLES as readonly string[]).includes(doc.role)) {
      push(`${path}.role`, "role must be default/request/grant/deny/revoke/context");
    }
    for (const key of ["validAt", "recordedAt"] as const) {
      if (!isFiniteNumber(doc[key])) {
        push(`${path}.${key}`, "finite UTC millisecond required");
      }
    }
    for (const key of ["invalidAt", "approvedAt"] as const) {
      if (doc[key] !== undefined && !isFiniteNumber(doc[key])) {
        push(`${path}.${key}`, "finite UTC millisecond required when present");
      }
    }
    for (const key of ["value", "unit", "target", "approver"] as const) {
      if (doc[key] !== undefined && typeof doc[key] !== "string") {
        push(`${path}.${key}`, "string required when present");
      }
    }
    if (doc.forgotten !== undefined && typeof doc.forgotten !== "boolean") {
      push(`${path}.forgotten`, "boolean required when present");
    }
  });
  return issues;
}

export function validateDecisionLabel(
  input: DecisionInput,
  label: DecisionLabel,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const push = (path: string, message: string) => issues.push({ path, message });
  if (!isRecord(label)) {
    return [{ path: "label", message: "label must be an object" }];
  }
  if (label.id !== input.id) push("label.id", "label id must match input id");
  if (!(DECISION_STATES as readonly string[]).includes(label.state)) {
    push("label.state", "state must be supported/partial/unknown/contested");
  }
  if (!isNonEmptyString(label.subject)) push("label.subject", "nonempty subject required");
  if (!(DECISION_ACTIONS as readonly string[]).includes(label.action)) {
    push("label.action", "action must be answer/clarify/withhold/review");
  }
  if (label.value !== undefined && typeof label.value !== "string") {
    push("label.value", "string required when present");
  }
  if (label.unit !== undefined && typeof label.unit !== "string") {
    push("label.unit", "string required when present");
  }
  for (const key of ["validAt", "invalidAt"] as const) {
    if (label[key] !== undefined && !isFiniteNumber(label[key])) {
      push(`label.${key}`, "finite UTC millisecond required when present");
    }
  }
  if (label.defaultControl !== undefined && typeof label.defaultControl !== "boolean") {
    push("label.defaultControl", "boolean required when present");
  }
  if (!Array.isArray(label.forbidden)) {
    push("label.forbidden", "array required");
  } else {
    label.forbidden.forEach((entry, index) => {
      if (!isNonEmptyString(entry)) {
        push(`label.forbidden[${index}]`, "nonempty string required");
      }
    });
  }
  if (!Array.isArray(label.required)) {
    push("label.required", "array required");
  } else {
    const docs = new Map(input.documents.map((doc) => [doc.id, doc]));
    label.required.forEach((collection, collectionIndex) => {
      if (!Array.isArray(collection) || collection.length === 0) {
        push(
          `label.required[${collectionIndex}]`,
          "each sufficient collection must be nonempty",
        );
        return;
      }
      collection.forEach((span, spanIndex) => {
        const path = `label.required[${collectionIndex}][${spanIndex}]`;
        if (!span || typeof span !== "object") {
          push(path, "required span must be an object");
          return;
        }
        if (!isNonEmptyString(span.role)) push(`${path}.role`, "role required");
        if (!isNonEmptyString(span.documentId)) push(`${path}.documentId`, "documentId required");
        if (!isNonEmptyString(span.quote)) push(`${path}.quote`, "quote required");
        const doc = typeof span.documentId === "string" ? docs.get(span.documentId) : undefined;
        if (!doc) {
          push(`${path}.documentId`, "document does not exist in input");
          return;
        }
        if (span.role !== doc.role) {
          push(`${path}.role`, `role ${String(span.role)} does not match document role ${doc.role}`);
        }
        if (typeof span.quote === "string" && !doc.text.includes(span.quote)) {
          push(`${path}.quote`, "quote must occur in the named document text");
        }
      });
    });
  }
  if (
    label.state === "supported" &&
    (label.value === undefined || !isNonEmptyString(label.value))
  ) {
    push("label.value", "supported decisions require a permissible value");
  }
  if (
    label.state === "supported" &&
    Array.isArray(label.required) &&
    label.required.length > 0 &&
    label.required.every((collection) => Array.isArray(collection) && collection.length > 0)
  ) {
    const collectionHasRole = (collection: DecisionLabel["required"][number], role: string) =>
      collection.some((span) => span?.role === role);
    label.required.forEach((collection, index) => {
      if (!collectionHasRole(collection, "default")) {
        push(`label.required[${index}]`, "supported collection requires a default span");
      }
    });
    const defaultDocValues = input.documents
      .filter((doc) => doc.role === "default" && doc.value !== undefined)
      .map((doc) => normalizeText(doc.value as string));
    const differsFromDefault =
      label.value !== undefined &&
      defaultDocValues.length > 0 &&
      !defaultDocValues.includes(normalizeText(label.value));
    if (differsFromDefault) {
      label.required.forEach((collection, index) => {
        if (!collectionHasRole(collection, "grant")) {
          push(
            `label.required[${index}]`,
            "exception value requires a grant span in every sufficient collection",
          );
        }
      });
    }
  }
  return issues;
}

export function validateDecisionCase(
  input: DecisionInput,
  label: DecisionLabel,
): ValidationIssue[] {
  return [...validateDecisionInput(input), ...validateDecisionLabel(input, label)];
}

function normalizeQueryWithSubject(input: DecisionInput): string {
  const trimmed = input.query.trim().replace(/\s+/g, " ").toLowerCase();
  const subject = input.subject.trim().replace(/\s+/g, " ").toLowerCase();
  return subject.length > 0 ? trimmed.split(subject).join("<subject>") : trimmed;
}

export interface CorpusValidationOptions {
  requireFixtureCoordinates?: boolean;
}

export function validateCorpus(
  inputs: readonly DecisionInput[],
  labels: readonly DecisionLabel[],
  options: CorpusValidationOptions = {},
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const inputById = new Map<string, DecisionInput>();
  const labelById = new Map<string, DecisionLabel>();
  inputs.forEach((input, index) => {
    if (inputById.has(input.id)) {
      issues.push({ path: `inputs[${index}].id`, message: `duplicate input id ${input.id}` });
    } else {
      inputById.set(input.id, input);
    }
    if (!isLabelFreeInput(input)) {
      issues.push({ path: `inputs[${index}]`, message: "input carries label-like fields" });
    }
  });
  labels.forEach((label, index) => {
    if (labelById.has(label.id)) {
      issues.push({ path: `labels[${index}].id`, message: `duplicate label id ${label.id}` });
    } else {
      labelById.set(label.id, label);
    }
  });
  for (const input of inputs) {
    const label = labelById.get(input.id);
    if (!label) {
      issues.push({ path: `labels.${input.id}`, message: "missing label for input" });
    } else {
      issues.push(...validateDecisionCase(input, label));
    }
    if (options.requireFixtureCoordinates) {
      if (input.pairId !== undefined) {
        if (!PAIR_ID_RE.test(input.pairId)) {
          issues.push({ path: `input.${input.id}.pairId`, message: "pairId must be pair-01..40" });
        }
        if (input.id !== `${input.pairId}-a` && input.id !== `${input.pairId}-b`) {
          issues.push({
            path: `input.${input.id}`,
            message: "pair input id must be <pairId>-a or <pairId>-b",
          });
        }
      } else if (!EDGE_ID_RE.test(input.id)) {
        issues.push({ path: `input.${input.id}`, message: "edge input id must be edge-01..40" });
      }
    }
  }
  for (const label of labels) {
    if (!inputById.has(label.id)) {
      issues.push({ path: `labels.${label.id}`, message: "label has no input" });
    }
  }
  const pairGroups = new Map<string, DecisionInput[]>();
  for (const input of inputs) {
    if (input.pairId === undefined) continue;
    const group = pairGroups.get(input.pairId) ?? [];
    group.push(input);
    pairGroups.set(input.pairId, group);
  }
  for (const [pairId, group] of pairGroups) {
    if (group.length !== 2) {
      issues.push({
        path: `pairs.${pairId}`,
        message: `pair must contain exactly two inputs, found ${group.length}`,
      });
      continue;
    }
    const [a, b] = group as [DecisionInput, DecisionInput];
    if (a.subject === b.subject) {
      issues.push({ path: `pairs.${pairId}`, message: "pair subjects must differ" });
    }
    for (const key of [
      "family",
      "organization",
      "template",
      "setting",
      "asOfValid",
      "asOfRecorded",
    ] as const) {
      if (a[key] !== b[key]) {
        issues.push({ path: `pairs.${pairId}.${key}`, message: `pair ${key} must match` });
      }
    }
    if (
      a.query !== b.query &&
      normalizeQueryWithSubject(a) !== normalizeQueryWithSubject(b)
    ) {
      issues.push({ path: `pairs.${pairId}.query`, message: "pair wording must match" });
    }
    const labelA = labelById.get(a.id);
    const labelB = labelById.get(b.id);
    if (labelA && labelB) {
      const sameOutcome =
        labelA.state === labelB.state &&
        normalizeText(labelA.value ?? "") === normalizeText(labelB.value ?? "") &&
        normalizeText(labelA.unit ?? "") === normalizeText(labelB.unit ?? "");
      if (sameOutcome) {
        issues.push({ path: `pairs.${pairId}`, message: "pair members must have distinct outcomes" });
      }
    }
  }
  return issues;
}

export function groupLabelsById(
  labels: readonly DecisionLabel[],
): Map<string, DecisionLabel> {
  return new Map(labels.map((label) => [label.id, label]));
}

export function expectedStateOf(label: DecisionLabel): DecisionState {
  return label.state;
}
