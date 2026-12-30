/**
 * Spec 27 §91 — strict, bounded validation for learning turn batches.
 * Pure: no database, clock, network or ambient authority. A valid batch is
 * normalized to declared fields only; undeclared payload or authority fields,
 * malformed turns and oversized envelopes reject atomically before staging.
 * Non-final turns stay valid so callers can stop at a partial stream.
 */

import { encodeUtf8 } from "./utf8-spans.ts";
import { CortexError } from "./types.ts";

export const LEARNING_MAX_BATCH_EVENTS = 32;
export const LEARNING_MAX_BATCH_BYTES = 64 * 1024;
const MAX_OPAQUE_LENGTH = 256;
const ROLES: readonly string[] = ["user", "assistant", "tool", "unknown"];
const BATCH_KEYS: readonly string[] = ["scopeId", "sessionId", "consent", "events"];
const TURN_KEYS: readonly string[] = [
  "eventId", "sequence", "role", "content", "timestamp", "final", "speakerId",
];

export type LearningTurnRole = "user" | "assistant" | "tool" | "unknown";

export interface LearningTurn {
  eventId: string;
  sequence: number;
  role: LearningTurnRole;
  content: string;
  timestamp: number;
  final: boolean;
  speakerId?: string;
}

export interface LearningBatch {
  scopeId: string;
  sessionId: string;
  consent: boolean;
  events: LearningTurn[];
}


function invalid(field: string, message: string): CortexError {
  return new CortexError("learning.invalid_envelope", `${field}: ${message}`, {
    field,
    reason: message,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function rejectUnknownKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  prefix: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) throw invalid(`${prefix}.${key}`, "undeclared field");
  }
}

function opaqueString(value: unknown, field: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_OPAQUE_LENGTH ||
    value.trim() !== value ||
    value.trim().length === 0
  ) {
    throw invalid(field, `must be a non-empty opaque string <= ${MAX_OPAQUE_LENGTH} chars`);
  }
  return value;
}

function normalizeTurn(input: unknown, index: number): LearningTurn {
  const prefix = `events[${index}]`;
  if (!isRecord(input)) throw invalid(prefix, "must be an object");
  rejectUnknownKeys(input, TURN_KEYS, prefix);
  const eventId = opaqueString(input.eventId, `${prefix}.eventId`);
  const sequence = input.sequence;
  if (typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence < 1) {
    throw invalid(`${prefix}.sequence`, "must be a positive safe integer");
  }
  const role = input.role;
  if (typeof role !== "string" || !ROLES.includes(role)) {
    throw invalid(`${prefix}.role`, `must be one of ${ROLES.join(", ")}`);
  }
  const content = input.content;
  if (typeof content !== "string") throw invalid(`${prefix}.content`, "must be a string");
  const timestamp = input.timestamp;
  if (typeof timestamp !== "number" || !Number.isSafeInteger(timestamp) || timestamp < 0) {
    throw invalid(`${prefix}.timestamp`, "must be a non-negative safe integer (ms)");
  }
  const final = input.final;
  if (typeof final !== "boolean") throw invalid(`${prefix}.final`, "must be a boolean");
  let speakerId: string | undefined;
  if (input.speakerId !== undefined) {
    speakerId = opaqueString(input.speakerId, `${prefix}.speakerId`);
  }
  return {
    eventId,
    sequence,
    role: role as LearningTurnRole,
    content,
    timestamp,
    final,
    ...(speakerId !== undefined ? { speakerId } : {}),
  };
}

export function validateLearningBatch(input: unknown): LearningBatch {
  if (!isRecord(input)) throw invalid("batch", "must be an object");
  rejectUnknownKeys(input, BATCH_KEYS, "batch");
  const scopeId = opaqueString(input.scopeId, "scopeId");
  const sessionId = opaqueString(input.sessionId, "sessionId");
  const consent = input.consent;
  if (typeof consent !== "boolean") throw invalid("consent", "must be a boolean");
  const rawEvents = input.events;
  if (!Array.isArray(rawEvents)) throw invalid("events", "must be an array");
  if (rawEvents.length > LEARNING_MAX_BATCH_EVENTS) {
    throw invalid("events", `must contain at most ${LEARNING_MAX_BATCH_EVENTS} events`);
  }
  const events: LearningTurn[] = [];
  let bytes = 0;
  for (let index = 0; index < rawEvents.length; index += 1) {
    const turn = normalizeTurn(rawEvents[index], index);
    bytes += encodeUtf8(turn.content).length;
    if (bytes > LEARNING_MAX_BATCH_BYTES) {
      throw invalid("events", `admitted content exceeds ${LEARNING_MAX_BATCH_BYTES} UTF-8 bytes`);
    }
    events.push(turn);
  }
  return { scopeId, sessionId, consent, events };
}
