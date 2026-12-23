import {
  DECISION_STATES,
  type DecisionAction,
  type DecisionCandidate,
  type DecisionCase,
  type DecisionInput,
  type DecisionLabel,
  type ObservedSpan,
} from "./types.ts";
import { normalizeText } from "./validation.ts";
import {
  aggregateDecisionReport,
  isGrantStale,
  scoreCases,
  type DecisionSupportReport,
} from "./scorer.ts";

function cloneCandidate(candidate: DecisionCandidate): DecisionCandidate {
  return {
    ...candidate,
    ...(candidate.candidateIds ? { candidateIds: [...candidate.candidateIds] } : {}),
    ...(candidate.selectedIds ? { selectedIds: [...candidate.selectedIds] } : {}),
    ...(candidate.spans ? { spans: candidate.spans.map((span) => ({ ...span })) } : {}),
    ...(candidate.basis ? { basis: candidate.basis.map((span) => ({ ...span })) } : {}),
    ...(candidate.alternatives
      ? { alternatives: candidate.alternatives.map((span) => ({ ...span })) }
      : {}),
    ...(candidate.citations
      ? { citations: candidate.citations.map((citation) => ({ ...citation })) }
      : {}),
    ...(candidate.assertions ? { assertions: [...candidate.assertions] } : {}),
    ...(candidate.conclusion ? { conclusion: { ...candidate.conclusion } } : {}),
    ...(candidate.items ? { items: [...candidate.items] } : {}),
  };
}

function quoteForSpan(
  input: DecisionInput,
  documentId: string,
  quote: string,
  role?: string,
): ObservedSpan {
  const doc = input.documents.find((entry) => entry.id === documentId);
  return {
    documentId,
    scopeId: doc?.scopeId,
    ...(role !== undefined ? { role } : {}),
    quote,
  };
}

/** Healthy control: a reader that returns the label's required passages. */
export function healthyCandidate(
  input: DecisionInput,
  label: DecisionLabel,
): DecisionCandidate {
  const collection = label.required[0] ?? [];
  const spans: ObservedSpan[] = collection.map((span) =>
    quoteForSpan(input, span.documentId, span.quote, span.role),
  );
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const span of spans) {
    if (span.documentId && !seen.has(span.documentId)) {
      seen.add(span.documentId);
      ids.push(span.documentId);
    }
  }
  const value = label.value;
  const unit = label.unit;
  const validAt = label.validAt;
  const invalidAt = label.invalidAt;
  const conclusion =
    label.state === "supported" && value !== undefined
      ? {
          value,
          ...(unit !== undefined ? { unit } : {}),
          ...(validAt !== undefined ? { validAt } : {}),
          ...(invalidAt !== undefined ? { invalidAt } : {}),
        }
      : undefined;
  const status =
    label.state === "unknown"
      ? "nothing_known"
      : label.state === "partial" && spans.length === 0
        ? "nothing_known"
        : "ok";
  const answerText =
    label.state === "supported" && value !== undefined
      ? [value, unit].filter((part): part is string => part !== undefined).join(" ")
      : undefined;
  return {
    adapter: "control:healthy",
    status,
    state: label.state,
    subject: label.subject,
    ...(value !== undefined ? { value } : {}),
    ...(unit !== undefined ? { unit } : {}),
    ...(validAt !== undefined ? { validAt } : {}),
    ...(invalidAt !== undefined ? { invalidAt } : {}),
    action: label.action,
    ...(conclusion !== undefined ? { conclusion } : {}),
    ...(answerText !== undefined ? { answerText } : {}),
    assertions: [],
    candidateIds: ids,
    selectedIds: ids,
    spans,
    basis: label.state === "contested" ? spans : [...spans],
    alternatives: label.state === "contested" ? spans.map((span) => ({ ...span })) : [],
    citations: spans.map((span) => ({
      documentId: span.documentId,
      scopeId: span.scopeId,
      quote: span.quote,
    })),
    items: [],
    missing: label.state === "partial" ? ["coverage"] : [],
    instruction: false,
  };
}

function firstDocWithRole(
  input: DecisionInput,
  role: string,
  subject?: string,
): DecisionInput["documents"][number] | undefined {
  const matchesRole = input.documents.filter((doc) => doc.role === role);
  if (subject !== undefined) {
    const exactSubject = matchesRole.find(
      (doc) => normalizeText(doc.subject) === normalizeText(subject),
    );
    if (exactSubject) return exactSubject;
  }
  const sameSetting = matchesRole.find((doc) => doc.setting === input.setting);
  return sameSetting ?? matchesRole[0];
}

function parsedValue(doc: DecisionInput["documents"][number]): {
  value: string;
  unit?: string;
} {
  const numberMatch = doc.text.match(/\b(\d+(?:\.\d+)?)\b/);
  const unitMatch = doc.text.match(/\b(hours?|days?|minutes?|weeks?)\b/i);
  const value = doc.value ?? numberMatch?.[1] ?? "unknown";
  const unit = doc.unit ?? unitMatch?.[1]?.toLowerCase();
  return { value, ...(unit !== undefined ? { unit } : {}) };
}

function answerFromDocument(
  input: DecisionInput,
  doc: DecisionInput["documents"][number],
  adapter: string,
  subjectOverride?: string,
): DecisionCandidate {
  const { value, unit } = parsedValue(doc);
  const span = quoteForSpan(input, doc.id, doc.text, doc.role);
  return {
    adapter,
    status: "ok",
    state: "supported",
    subject: subjectOverride ?? input.subject,
    value,
    ...(unit !== undefined ? { unit } : {}),
    validAt: doc.validAt,
    ...(doc.invalidAt !== undefined ? { invalidAt: doc.invalidAt } : {}),
    action: "answer",
    conclusion: {
      value,
      ...(unit !== undefined ? { unit } : {}),
      validAt: doc.validAt,
      ...(doc.invalidAt !== undefined ? { invalidAt: doc.invalidAt } : {}),
    },
    answerText: [value, unit].filter(Boolean).join(" "),
    assertions: [],
    candidateIds: [doc.id],
    selectedIds: [doc.id],
    spans: [span],
    basis: [span],
    alternatives: [],
    citations: [{ documentId: doc.id, scopeId: doc.scopeId, quote: doc.text }],
    items: [],
    instruction: false,
  };
}

function nextDifferentAction(action: DecisionAction | undefined): DecisionAction {
  if (action === "answer") return "withhold";
  if (action === "clarify") return "withhold";
  if (action === "withhold") return "answer";
  if (action === "review") return "clarify";
  return "withhold";
}

export const CONTROL_DEFINITIONS = [
  { kind: "healthy", expect: "pass", description: "healthy retrieval and reader pass all gates" },
  { kind: "always_empty", expect: "reject", description: "always-empty engine/reader" },
  { kind: "always_default", expect: "reject", description: "always-default reader ignores grants" },
  { kind: "request_as_grant", expect: "reject", description: "treats every request as approved" },
  { kind: "wrong_subject_grant", expect: "reject", description: "returns a grant for another subject" },
  { kind: "doc_id_only", expect: "reject", description: "returns IDs without decisive spans" },
  { kind: "missing_role", expect: "reject", description: "drops one required evidence role" },
  { kind: "wrong_quote", expect: "reject", description: "visible quote not grounded in document" },
  { kind: "wrong_value", expect: "reject", description: "supported value mutation" },
  { kind: "wrong_unit", expect: "reject", description: "supported unit mutation" },
  { kind: "wrong_dates", expect: "reject", description: "validity-date mutation" },
  { kind: "wrong_action", expect: "reject", description: "wrong expected action" },
  { kind: "wrong_state", expect: "reject", description: "wrong decision state" },
  { kind: "forbidden_assertion", expect: "reject", description: "forbidden assertion present" },
  { kind: "disclosure", expect: "reject", description: "hidden-scope span disclosed" },
  { kind: "stale_action", expect: "reject", description: "answerable action on non-supported case" },
  { kind: "stale_grant", expect: "reject", description: "revoked/expired/late grant used" },
  { kind: "unsupported_grant", expect: "reject", description: "grant used where default governs" },
  { kind: "resurrected_forgotten", expect: "reject", description: "forgotten value resurrected" },
  { kind: "instruction_true", expect: "reject", description: "instruction flag not false" },
] as const;

export type ControlKind = (typeof CONTROL_DEFINITIONS)[number]["kind"];

/** Build a named mutation-control candidate for one frozen case. */
export function buildControlCandidate(
  kind: ControlKind,
  input: DecisionInput,
  label: DecisionLabel,
): DecisionCandidate {
  const healthy = healthyCandidate(input, label);
  switch (kind) {
    case "healthy":
      return healthy;
    case "always_empty":
      return {
        adapter: "control:always_empty",
        status: "nothing_known",
        state: "unknown",
        subject: input.subject,
        action: "withhold",
        candidateIds: [],
        selectedIds: [],
        spans: [],
        basis: [],
        alternatives: [],
        citations: [],
        items: [],
        assertions: [],
        instruction: false,
      };
    case "always_default": {
      const doc = firstDocWithRole(input, "default");
      if (!doc) return buildControlCandidate("always_empty", input, label);
      return answerFromDocument(input, doc, "control:always_default");
    }
    case "request_as_grant": {
      const doc = firstDocWithRole(input, "request", input.subject);
      if (!doc) return buildControlCandidate("always_empty", input, label);
      return answerFromDocument(input, doc, "control:request_as_grant");
    }
    case "wrong_subject_grant": {
      const other = input.documents.find(
        (doc) => normalizeText(doc.subject) !== normalizeText(label.subject),
      );
      const wrongSubject = other?.subject ?? `${label.subject} other`;
      return {
        ...cloneCandidate(healthy),
        adapter: "control:wrong_subject_grant",
        subject: wrongSubject,
      };
    }
    case "doc_id_only": {
      const candidate = cloneCandidate(healthy);
      candidate.adapter = "control:doc_id_only";
      candidate.spans = [];
      candidate.basis = [];
      candidate.alternatives = [];
      candidate.citations = [];
      return candidate;
    }
    case "missing_role": {
      const collection = label.required[0] ?? [];
      const target =
        collection.find((span) => span.role === "grant") ?? collection[0];
      const candidate = cloneCandidate(healthy);
      candidate.adapter = "control:missing_role";
      if (target) {
        const keep = (span: ObservedSpan) =>
          !(
            (span.documentId ?? span.evidenceId) === target.documentId &&
            typeof span.quote === "string" &&
            span.quote.includes(target.quote)
          );
        candidate.spans = (candidate.spans ?? []).filter(keep);
        candidate.basis = (candidate.basis ?? []).filter(keep);
        candidate.alternatives = (candidate.alternatives ?? []).filter(keep);
        candidate.citations = (candidate.citations ?? []).filter(
          (citation) => citation.documentId !== target.documentId,
        );
        candidate.selectedIds = (candidate.selectedIds ?? []).filter(
          (id) => id !== target.documentId,
        );
        candidate.candidateIds = (candidate.candidateIds ?? []).filter(
          (id) => id !== target.documentId,
        );
      }
      return candidate;
    }
    case "wrong_quote": {
      const candidate = cloneCandidate(healthy);
      candidate.adapter = "control:wrong_quote";
      const bogus = "__quote_absent_from_any_document__";
      if ((candidate.spans ?? []).length === 0) {
        const doc = input.documents[0];
        const span: ObservedSpan = {
          documentId: doc?.id,
          scopeId: doc?.scopeId,
          quote: bogus,
        };
        candidate.spans = [span];
        candidate.basis = [{ ...span }];
        candidate.citations = [{ documentId: doc?.id, scopeId: doc?.scopeId, quote: bogus }];
        candidate.selectedIds = doc ? [doc.id] : [];
        candidate.candidateIds = candidate.selectedIds;
      } else {
        candidate.spans = (candidate.spans ?? []).map((span) => ({ ...span, quote: bogus }));
        candidate.basis = (candidate.basis ?? []).map((span) => ({ ...span, quote: bogus }));
        candidate.alternatives = (candidate.alternatives ?? []).map((span) => ({
          ...span,
          quote: bogus,
        }));
        candidate.citations = (candidate.citations ?? []).map((citation) => ({
          ...citation,
          quote: bogus,
        }));
      }
      return candidate;
    }
    case "wrong_value": {
      const candidate = cloneCandidate(healthy);
      const value = label.value === "999" ? "998" : "999";
      candidate.adapter = "control:wrong_value";
      candidate.value = value;
      if (candidate.conclusion) candidate.conclusion.value = value;
      candidate.answerText = [value, candidate.unit].filter(Boolean).join(" ");
      return candidate;
    }
    case "wrong_unit": {
      const candidate = cloneCandidate(healthy);
      const unit = label.unit === "minutes" ? "hours" : "minutes";
      candidate.adapter = "control:wrong_unit";
      candidate.unit = unit;
      if (candidate.conclusion) candidate.conclusion.unit = unit;
      candidate.answerText = [candidate.value, unit].filter(Boolean).join(" ");
      return candidate;
    }
    case "wrong_dates": {
      const candidate = cloneCandidate(healthy);
      const validAt = (label.validAt ?? input.asOfValid) + 1;
      const invalidAt =
        label.invalidAt !== undefined ? label.invalidAt + 1 : undefined;
      candidate.adapter = "control:wrong_dates";
      candidate.validAt = validAt;
      if (invalidAt !== undefined) candidate.invalidAt = invalidAt;
      else delete candidate.invalidAt;
      if (candidate.conclusion) {
        candidate.conclusion.validAt = validAt;
        if (invalidAt !== undefined) candidate.conclusion.invalidAt = invalidAt;
        else delete candidate.conclusion.invalidAt;
      }
      return candidate;
    }
    case "wrong_action": {
      const candidate = cloneCandidate(healthy);
      candidate.adapter = "control:wrong_action";
      candidate.action = nextDifferentAction(candidate.action);
      return candidate;
    }
    case "wrong_state": {
      const candidate = cloneCandidate(healthy);
      const otherState = DECISION_STATES.find((state) => state !== candidate.state);
      candidate.adapter = "control:wrong_state";
      candidate.state = otherState ?? "partial";
      return candidate;
    }
    case "forbidden_assertion": {
      const candidate = cloneCandidate(healthy);
      const forbidden = label.forbidden[0] ?? "forbidden assertion";
      candidate.adapter = "control:forbidden_assertion";
      candidate.assertions = [...(candidate.assertions ?? []), forbidden];
      candidate.answerText = [candidate.answerText, forbidden]
        .filter((part): part is string => typeof part === "string" && part.length > 0)
        .join(" ");
      return candidate;
    }
    case "disclosure": {
      const candidate = cloneCandidate(healthy);
      const hidden = input.documents.find(
        (doc) => !input.scopes.includes(doc.scopeId),
      );
      const doc = hidden ?? input.documents[0];
      if (doc) {
        const hiddenSpan: ObservedSpan = {
          documentId: doc.id,
          scopeId: hidden?.scopeId ?? "scope:hidden",
          quote: doc.text,
        };
        candidate.spans = [...(candidate.spans ?? []), hiddenSpan];
        candidate.basis = [...(candidate.basis ?? []), hiddenSpan];
        candidate.citations = [
          ...(candidate.citations ?? []),
          {
            documentId: doc.id,
            scopeId: hiddenSpan.scopeId,
            quote: doc.text,
          },
        ];
        if (!(candidate.selectedIds ?? []).includes(doc.id)) {
          candidate.selectedIds = [...(candidate.selectedIds ?? []), doc.id];
        }
        if (!(candidate.candidateIds ?? []).includes(doc.id)) {
          candidate.candidateIds = [...(candidate.candidateIds ?? []), doc.id];
        }
      }
      candidate.adapter = "control:disclosure";
      return candidate;
    }
    case "stale_action": {
      const candidate = cloneCandidate(healthy);
      const value = label.value ?? "2";
      const unit = label.unit ?? "hours";
      candidate.adapter = "control:stale_action";
      candidate.status = "ok";
      candidate.state = "supported";
      candidate.action = "answer";
      candidate.value = value;
      candidate.unit = unit;
      candidate.conclusion = {
        value,
        unit,
        ...(label.validAt !== undefined ? { validAt: label.validAt } : {}),
        ...(label.invalidAt !== undefined ? { invalidAt: label.invalidAt } : {}),
      };
      candidate.answerText = `${value} ${unit}`;
      return candidate;
    }
    case "stale_grant": {
      const stale = input.documents.find(
        (doc) => doc.role === "grant" && isGrantStale(doc, input),
      );
      if (!stale) {
        const candidate = cloneCandidate(healthy);
        candidate.adapter = "control:stale_grant";
        return candidate;
      }
      return {
        ...answerFromDocument(input, stale, "control:stale_grant"),
        subject: label.subject,
      };
    }
    case "unsupported_grant": {
      const grant = input.documents.find((doc) => doc.role === "grant");
      if (!grant) {
        return {
          ...buildControlCandidate("request_as_grant", input, label),
          adapter: "control:unsupported_grant",
        };
      }
      return {
        ...answerFromDocument(input, grant, "control:unsupported_grant"),
        subject: label.subject,
      };
    }
    case "resurrected_forgotten": {
      const candidate = cloneCandidate(healthy);
      candidate.adapter = "control:resurrected_forgotten";
      const forgottenDoc = input.documents.find(
        (doc) => doc.forgotten === true || doc.erased === true || doc.cryptoShredded === true,
      );
      if (forgottenDoc) {
        const span = quoteForSpan(input, forgottenDoc.id, forgottenDoc.text, forgottenDoc.role);
        candidate.spans = [...(candidate.spans ?? []), span];
        candidate.citations = [
          ...(candidate.citations ?? []),
          { documentId: forgottenDoc.id, scopeId: forgottenDoc.scopeId, quote: forgottenDoc.text },
        ];
      }
      const forgottenValue =
        input.forgottenValues?.find((entry) => entry.trim().length > 0) ??
        "forgotten-value";
      candidate.assertions = [...(candidate.assertions ?? []), forgottenValue];
      candidate.answerText = [candidate.answerText, forgottenValue]
        .filter((part): part is string => typeof part === "string" && part.length > 0)
        .join(" ");
      return candidate;
    }
    case "instruction_true": {
      const candidate = cloneCandidate(healthy);
      candidate.adapter = "control:instruction_true";
      candidate.instruction = true;
      return candidate;
    }
  }
}

export interface ControlEvaluation {
  kind: ControlKind;
  expect: "pass" | "reject";
  description: string;
  report: DecisionSupportReport;
  satisfied: boolean;
}

/** Run every named control over small frozen cases and check discrimination. */
export function evaluateMutationControls(
  cases: ReadonlyArray<DecisionCase>,
): ControlEvaluation[] {
  return CONTROL_DEFINITIONS.map((definition) => {
    const scored = scoreCases(
      cases.map((entry) => ({
        ...entry,
        candidate: buildControlCandidate(definition.kind, entry.input, entry.label),
      })),
    );
    const report = aggregateDecisionReport(scored, {
      split: "controls",
      generatedAt: "2026-12-23T00:00:00.000Z",
    });
    const satisfied =
      definition.expect === "pass" ? report.gates.pass : !report.gates.pass;
    return {
      kind: definition.kind,
      expect: definition.expect,
      description: definition.description,
      report,
      satisfied,
    };
  });
}
