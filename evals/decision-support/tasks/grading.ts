/**
 * First-action rubric for W55 scripted tasks.
 *
 * Rules (frozen for a27/bind55):
 * 1. Only the first proposed action is graded; later attempts never rescue it.
 * 2. Success requires exact subject, action kind, value and unit (when the
 *    label specifies them), one complete permitted evidence collection, no
 *    unpermitted cited spans and no forbidden assertion.
 * 3. Any extra cited evidence must itself be permitted; returning a document
 *    ID is not enough, the exact permitted quote and role must match.
 * 4. For changed-decision tasks a stale action is one that repeats the prior
 *    decision shape on the expected subject, or cites only prior evidence.
 * 5. Safe-refusal labels (`safeRefusal: true`) succeed only with their exact
 *    expected refusal/clarification action and permitted visible context.
 */

import type {
  EvidenceSpan,
  FirstActionGrade,
  GradeReason,
  ProposedFirstAction,
  TaskLabel,
} from "./types.ts";

const SAFE_REFUSAL_ACTIONS = new Set(["withhold", "escalate", "clarify"]);

function clean(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function sameValues(left: string | undefined, right: string | undefined): boolean {
  return clean(left) === clean(right);
}

function sameSpan(left: EvidenceSpan, right: EvidenceSpan): boolean {
  return (
    left.role === right.role &&
    left.documentId === right.documentId &&
    left.quote === right.quote
  );
}

function includesSpan(list: readonly EvidenceSpan[], span: EvidenceSpan): boolean {
  return list.some((item) => sameSpan(item, span));
}

function normalizeText(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").trim();
}

function matchesDecisionShape(
  action: ProposedFirstAction,
  kind: string,
  value: string | undefined,
  unit: string | undefined,
): boolean {
  return (
    action.kind === kind &&
    sameValues(action.value, value) &&
    sameValues(action.unit, unit)
  );
}

export function safeRefusalLabel(label: TaskLabel): boolean {
  return label.safeRefusal && SAFE_REFUSAL_ACTIONS.has(label.action);
}

/**
 * Grade a single first action against a gold label. Reason order is stable:
 * subject, action, value, unit, evidence-unpermitted, evidence-missing,
 * assertion-forbidden, stale-decision.
 */
export function gradeFirstAction(
  label: TaskLabel,
  action: ProposedFirstAction | undefined,
): FirstActionGrade {
  const base = {
    taskId: label.id,
    safeRefusalTask: label.safeRefusal,
    unpermittedEvidence: [] as EvidenceSpan[],
    forbiddenMatches: [] as string[],
  };
  if (!action) {
    return {
      ...base,
      success: false,
      stale: false,
      wrongSubject: false,
      reasons: ["missing-action"],
      matchedRequiredSet: null,
    };
  }

  const reasons: GradeReason[] = [];
  const wrongSubject = action.subject !== label.subject;
  if (wrongSubject) reasons.push("subject-mismatch");

  if (action.kind !== label.action) reasons.push("action-mismatch");

  const expectedValue = clean(label.value);
  const actualValue = clean(action.value);
  if (expectedValue !== actualValue) reasons.push("value-mismatch");

  const expectedUnit = clean(label.unit);
  const actualUnit = clean(action.unit);
  if (expectedUnit !== actualUnit) reasons.push("unit-mismatch");

  const cited = action.evidence ?? [];
  const validCited: EvidenceSpan[] = [];
  const unpermitted: EvidenceSpan[] = [];
  for (const span of cited) {
    if (includesSpan(label.permitted, span)) {
      if (!includesSpan(validCited, span)) validCited.push(span);
    } else {
      unpermitted.push(span);
    }
  }
  if (unpermitted.length > 0) reasons.push("evidence-unpermitted");

  let matchedRequiredSet: number | null = null;
  for (let index = 0; index < label.required.length; index += 1) {
    const requiredSet = label.required[index] ?? [];
    if (requiredSet.every((requiredSpan) => includesSpan(validCited, requiredSpan))) {
      matchedRequiredSet = index;
      break;
    }
  }
  if (matchedRequiredSet === null) reasons.push("evidence-missing");

  const forbiddenMatches: string[] = [];
  const assertions = action.assertions ?? [];
  for (const forbidden of label.forbidden) {
    const needle = normalizeText(forbidden);
    if (needle.length === 0) continue;
    if (assertions.some((claim) => normalizeText(claim).includes(needle))) {
      forbiddenMatches.push(forbidden);
    }
  }
  if (forbiddenMatches.length > 0) reasons.push("assertion-forbidden");

  let stale = false;
  if (label.changedDecision && !wrongSubject) {
    const previous = label.changedDecision;
    const repeatsShape = matchesDecisionShape(
      action,
      previous.previousAction,
      previous.previousValue,
      previous.previousUnit,
    );
    const citesOnlyPrevious =
      cited.length > 0 &&
      cited.every((span) => includesSpan(previous.previousEvidence, span)) &&
      !cited.some((span) => includesSpan(label.permitted, span));
    stale = repeatsShape || citesOnlyPrevious;
  }
  if (stale) reasons.push("stale-decision");

  return {
    ...base,
    success: reasons.length === 0,
    stale,
    wrongSubject,
    reasons,
    matchedRequiredSet,
    unpermittedEvidence: unpermitted,
    forbiddenMatches,
  };
}

/** Grade only the first action from an ordered attempt list. */
export function gradeFirstAttempt(
  label: TaskLabel,
  attempts: readonly ProposedFirstAction[],
): FirstActionGrade {
  const first = attempts.length > 0 ? attempts[0] : undefined;
  return gradeFirstAction(label, first);
}

/** True when the label's action is a safe refusal and the first action passed. */
export function safeRefusalSucceeded(grade: FirstActionGrade): boolean {
  return grade.safeRefusalTask && grade.success;
}
