/** Evaluation-only reader input masking and deterministic exact-answer grading. */

import { isNonEmptyString } from "./p89-support.ts";

const opaqueSessionId = (index: number): string => `masked-session-${index}`;
const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function maskSessions(
  sessions: readonly { id: string; text: string }[],
): { visible: { id: string; text: string }[]; inverse: Map<string, string> } {
  const seen = new Set<string>();
  const mapping = new Map<string, string>();
  const inverse = new Map<string, string>();
  sessions.forEach((session, index) => {
    if (!isNonEmptyString(session.id)) {
      throw new Error("session id must be a non-empty string");
    }
    if (seen.has(session.id)) throw new Error(`duplicate session id: ${session.id}`);
    seen.add(session.id);
    const opaque = opaqueSessionId(index);
    mapping.set(session.id, opaque);
    inverse.set(opaque, session.id);
  });
  const orderedIds = sessions
    .map((session) => session.id)
    .sort((left, right) => right.length - left.length);
  const pattern =
    orderedIds.length === 0
      ? null
      : new RegExp(orderedIds.map(escapeRegExp).join("|"), "g");
  const visible = sessions.map((session, index) => ({
    id: opaqueSessionId(index),
    text:
      pattern === null
        ? session.text
        : session.text.replace(pattern, (matched) => mapping.get(matched) ?? matched),
  }));
  return { visible, inverse };
}

export function gradeAnswer(
  expected: { value: string; required: string[] },
  observed: { value: string; citations: string[] },
): boolean {
  if (
    typeof expected.value !== "string" ||
    typeof observed.value !== "string" ||
    expected.value !== observed.value
  ) {
    return false;
  }
  if (
    !Array.isArray(expected.required) ||
    expected.required.length === 0 ||
    !Array.isArray(observed.citations) ||
    observed.citations.length === 0
  ) {
    return false;
  }
  const required = new Set(expected.required);
  if (
    required.size !== expected.required.length ||
    expected.required.some((citation) => typeof citation !== "string" || citation.length === 0)
  ) {
    return false;
  }
  const observedSet = new Set(observed.citations);
  if (
    observedSet.size !== observed.citations.length ||
    observed.citations.some((citation) => typeof citation !== "string" || citation.length === 0)
  ) {
    return false;
  }
  return observedSet.size === required.size && [...observedSet].every((id) => required.has(id));
}
