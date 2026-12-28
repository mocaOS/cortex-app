/**
 * Maintained-question SDK transport helpers (Spec 27 §92).
 *
 * Core owns validation, previews and refresh decisions; the SDK only unwraps
 * the `/v1/pages` question envelopes into the exact engine shapes and fails
 * explicitly when a responder predates the question extension.
 */
import { CortexError } from "@mocaos/cortex-core";
import type { QuestionPreview, QuestionView } from "@mocaos/cortex-core";

const QUESTION_SECTION_STATUSES = new Set([
  "active",
  "withheld_pending_repair",
  "contested",
  "unknown",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Explicit typed failure when the responder/engine lacks the question extension. */
export function questionUnsupported(
  operation: string,
  details: Record<string, unknown> = {},
): CortexError {
  return new CortexError(
    "question.unsupported",
    `maintained-question extension is missing or unsupported for ${operation}`,
    { feature: "question", reason: "missing_extension", operation, ...details },
  );
}

function invalidQuestionResponse(operation: string, reason: string): CortexError {
  return new CortexError(
    "question.invalid_response",
    `maintained-question response is malformed for ${operation}: ${reason}`,
    { feature: "question", operation, reason },
  );
}

function isQuestionSection(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    typeof value["sectionKey"] === "string" &&
    typeof value["status"] === "string" &&
    QUESTION_SECTION_STATUSES.has(value["status"]) &&
    (value["text"] === null || typeof value["text"] === "string") &&
    Array.isArray(value["supportIds"]) &&
    value["supportIds"].every((id) => typeof id === "string")
  );
}

function isQuestionView(value: unknown): value is QuestionView {
  if (!isRecord(value)) return false;
  return (
    typeof value["scopeId"] === "string" &&
    typeof value["slug"] === "string" &&
    typeof value["revision"] === "string" &&
    value["revision"].length > 0 &&
    Array.isArray(value["sections"]) &&
    value["sections"].every(isQuestionSection)
  );
}

function isQuestionPreview(value: unknown): value is QuestionPreview {
  if (!isRecord(value)) return false;
  return (
    typeof value["revision"] === "string" &&
    value["revision"].length > 0 &&
    Array.isArray(value["changed"]) &&
    value["changed"].every((key) => typeof key === "string")
  );
}

/**
 * Extract the engine `QuestionView` from `GET /v1/pages/:slug` or
 * `POST /v1/pages/:slug/refresh`. A legacy page envelope (or any payload with
 * no question view) yields typed `question.unsupported`, never a page cast to
 * a view.
 */
export function parseQuestionViewPayload(payload: unknown, operation: string): QuestionView {
  const record = isRecord(payload) ? payload : undefined;
  const nested = record !== undefined && isRecord(record["question"])
    ? record["question"]
    : record !== undefined && isRecord(record["view"])
      ? record["view"]
      : undefined;
  const candidate = nested ?? (isQuestionView(payload) ? payload : undefined);
  if (candidate === undefined) {
    throw questionUnsupported(operation, {
      missing: "question_view",
      ...(record !== undefined && isRecord(record["page"]) ? { legacyPage: true } : {}),
    });
  }
  if (!isQuestionView(candidate)) {
    const reason = isRecord(candidate) && typeof candidate["revision"] === "string"
      ? "sections"
      : "view_fields";
    throw invalidQuestionResponse(operation, reason);
  }
  return candidate;
}

/**
 * Extract the engine `QuestionPreview` from `GET /v1/pages/:slug/preview`.
 */
export function parseQuestionPreviewPayload(payload: unknown, operation: string): QuestionPreview {
  const record = isRecord(payload) ? payload : undefined;
  const nested = record !== undefined && isRecord(record["preview"]) ? record["preview"] : undefined;
  const candidate = nested ?? (isQuestionPreview(payload) ? payload : undefined);
  if (candidate === undefined) {
    throw questionUnsupported(operation, { missing: "question_preview" });
  }
  if (!isQuestionPreview(candidate)) {
    throw invalidQuestionResponse(operation, "preview_fields");
  }
  return { revision: candidate.revision, changed: [...candidate.changed] };
}

/**
 * Extract `{ revision }` from `POST /v1/pages` when a question definition is
 * submitted. The daemon exposes `definitionRevision`; older question-aware
 * responders may only nest the view, so accept that shape but never a plain
 * knowledge-page creation payload.
 */
export function parseQuestionDefinePayload(
  payload: unknown,
  operation: string,
): { revision: string } {
  const record = isRecord(payload) ? payload : undefined;
  if (record === undefined) {
    throw questionUnsupported(operation, { missing: "question_definition" });
  }
  const definitionRevision =
    typeof record["definitionRevision"] === "string" && record["definitionRevision"].length > 0
      ? record["definitionRevision"]
      : typeof record["definition_revision"] === "string" && record["definition_revision"].length > 0
        ? record["definition_revision"]
        : undefined;
  const view = isRecord(record["question"])
    ? record["question"]
    : isRecord(record["view"])
      ? record["view"]
      : undefined;
  const extensionPresent =
    definitionRevision !== undefined ||
    record["defined"] === true ||
    view !== undefined;
  if (!extensionPresent) {
    throw questionUnsupported(operation, {
      missing: "question_definition",
      ...(isRecord(record["page"]) ? { legacyPage: true } : {}),
    });
  }
  const revision =
    definitionRevision ??
    (isQuestionView(view) ? view.revision : undefined) ??
    (typeof record["revision"] === "string" && record["revision"].length > 0
      ? record["revision"]
      : undefined);
  if (revision === undefined) {
    throw invalidQuestionResponse(operation, "definition_revision");
  }
  return { revision };
}
