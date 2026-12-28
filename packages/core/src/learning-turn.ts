/**
 * Spec 27 §91 provenance bridge: map a final learning turn into the existing
 * SessionCaptureManager input without creating a second transcript or granting
 * the speaker signer authority.
 *
 * `LearningTurn` mirrors the structural contract in learning-input.ts so this
 * module composes without importing a sibling proposal file. The returned
 * SessionCaptureTurnInput keeps the original role and source timestamp; the
 * optional speakerId stays in learning_events, never in capture or a signer.
 */

import { canonicalize, sha256Hex } from "./crypto.ts";
import type { SessionCaptureTurnInput } from "./p65-session-capture.ts";
import { CortexError } from "./types.ts";

const LEARNING_SESSION_SCHEMA = "cortex/learning-session@1" as const;
const LEARNING_SOURCE_SCHEME = "learning" as const;
/** Stable task key: echoed tool declarations never change learning task identity. */
const LEARNING_TASK_KEY = "learning" as const;

import type { LearningTurn as LearningInputTurn } from "./learning-input.ts";

type LearningTurn = LearningInputTurn & {
  toolCalls?: readonly unknown[];
  toolRefs?: readonly unknown[];
};

function invalid(code: string, message: string): never {
  throw new CortexError(code, message);
}

function requireOpaque(
  value: unknown,
  field: string,
  maxLength: number,
): string {
  if (typeof value !== "string") {
    invalid("invalid_learning_turn", `${field} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) {
    invalid(
      "invalid_learning_turn",
      `${field} must be a non-empty string <= ${maxLength} chars`,
    );
  }
  return trimmed;
}

/**
 * Convert one admitted final learning turn into SessionCaptureTurnInput.
 *
 * - Internal sessionId is `learn_<sha256(canonical(producer, sessionId))>`; the
 *   capture idempotency key then adds scopeId, isolating replay per scope while
 *   distinguishing producers that reuse a session label.
 * - sequence maps verbatim to turnIndex; role and timestamp stay intact.
 * - speakerId and echoed tool declarations (toolCalls/toolRefs) are absent:
 *   speakers live in learning_events, so they cannot alter capture role,
 *   taskKey, task segmentation, or signer identity.
 */
export function toCaptureTurn(
  turn: LearningTurn,
  producer: string,
  sessionId: string,
): SessionCaptureTurnInput {
  if (turn === null || typeof turn !== "object") {
    invalid("invalid_learning_turn", "turn must be an object");
  }
  const producerId = requireOpaque(producer, "producer", 128);
  const session = requireOpaque(sessionId, "sessionId", 256);
  requireOpaque(turn.eventId, "eventId", 256);
  const role = requireOpaque(turn.role, "role", 64);
  if (typeof turn.content !== "string") {
    invalid("invalid_learning_turn", "content must be a string");
  }
  if (!Number.isSafeInteger(turn.sequence) || turn.sequence < 1) {
    invalid(
      "invalid_learning_turn",
      "sequence must be a positive safe integer",
    );
  }
  if (
    typeof turn.timestamp !== "number" ||
    !Number.isSafeInteger(turn.timestamp) ||
    turn.timestamp < 0
  ) {
    invalid(
      "invalid_learning_turn",
      "timestamp must be a non-negative safe integer (UTC ms)",
    );
  }
  if (turn.final !== true) {
    invalid("invalid_learning_turn", "only final turns can enter learning");
  }
  if (turn.speakerId !== undefined) {
    requireOpaque(turn.speakerId, "speakerId", 256);
  }
  const internalSessionId = `learn_${sha256Hex(
    canonicalize({
      schema: LEARNING_SESSION_SCHEMA,
      producer: producerId,
      session,
    }),
  )}`;
  return {
    sessionId: internalSessionId,
    turnIndex: turn.sequence,
    role,
    content: turn.content,
    timestamp: turn.timestamp,
    harnessId: producerId,
    taskKey: LEARNING_TASK_KEY,
  };
}

function encodeSegment(value: string, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    invalid("invalid_learning_source", `${field} must be a non-empty string`);
  }
  try {
    return encodeURIComponent(value);
  } catch {
    return invalid(
      "invalid_learning_source",
      `${field} is not a valid Unicode segment`,
    );
  }
}

/**
 * Deterministic, collision-safe source URI: each segment is percent-encoded
 * separately so slashes, query characters and Unicode cannot shift the path.
 */
export function learningSourceUri(
  scopeId: string,
  producer: string,
  sessionId: string,
  eventId: string,
): string {
  return `${LEARNING_SOURCE_SCHEME}://${encodeSegment(scopeId, "scopeId")}/${encodeSegment(
    producer,
    "producer",
  )}/${encodeSegment(sessionId, "sessionId")}/${encodeSegment(eventId, "eventId")}`;
}
