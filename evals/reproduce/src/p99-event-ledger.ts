/**
 * Independent append-only event ledger for p99 job-recovery observations.
 *
 * The ledger lives only inside the disposable probe directory. It is written
 * by the parent (staging, promotion, claim, close) and by the bounded child
 * (reopen, drain, persisted effects, readiness) so effect counts can be
 * cross-checked independently of the probe's return value.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";

export const P99_EVENT_LEDGER_SCHEMA = "cortex/p99-event-ledger@1" as const;

export type P99LedgerActor = "parent" | "child";

export interface P99LedgerEvent {
  schema: typeof P99_EVENT_LEDGER_SCHEMA;
  type: string;
  atMs: number;
  actor: P99LedgerActor;
  data?: Record<string, unknown>;
}

export type P99LedgerEventInput = Omit<P99LedgerEvent, "schema">;

export function appendLedgerEvent(path: string, event: P99LedgerEventInput): void {
  if (typeof event.type !== "string" || event.type.length === 0) {
    throw new Error("p99 ledger event type is required");
  }
  if (!Number.isFinite(event.atMs)) {
    throw new Error("p99 ledger event atMs must be finite");
  }
  const line = JSON.stringify({
    schema: P99_EVENT_LEDGER_SCHEMA,
    type: event.type,
    atMs: event.atMs,
    actor: event.actor,
    ...(event.data !== undefined ? { data: event.data } : {}),
  });
  appendFileSync(path, `${line}\n`, { encoding: "utf8", mode: 0o600 });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function readLedgerEvents(path: string): P99LedgerEvent[] {
  if (!existsSync(path)) return [];
  const text = readFileSync(path, "utf8");
  const lines = text.split(/\r?\n/u).filter((line) => line.trim().length > 0);
  return lines.map((line, index) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new Error(`p99 ledger line ${index + 1} is not valid JSON`);
    }
    if (!isRecord(parsed)) throw new Error(`p99 ledger line ${index + 1} is not an object`);
    if (parsed.schema !== P99_EVENT_LEDGER_SCHEMA) {
      throw new Error(`p99 ledger line ${index + 1} has an unexpected schema`);
    }
    const type = parsed.type;
    if (typeof type !== "string" || type.length === 0) {
      throw new Error(`p99 ledger line ${index + 1} is missing type`);
    }
    const atMs = parsed.atMs;
    if (typeof atMs !== "number" || !Number.isFinite(atMs)) {
      throw new Error(`p99 ledger line ${index + 1} has an invalid clock`);
    }
    const actor = parsed.actor;
    if (actor !== "parent" && actor !== "child") {
      throw new Error(`p99 ledger line ${index + 1} has an invalid actor`);
    }
    const rawData = parsed.data;
    let data: Record<string, unknown> | undefined;
    if (rawData !== undefined) {
      if (!isRecord(rawData)) {
        throw new Error(`p99 ledger line ${index + 1} has invalid data`);
      }
      data = rawData;
    }
    return {
      schema: P99_EVENT_LEDGER_SCHEMA,
      type,
      atMs,
      actor,
      ...(data !== undefined ? { data } : {}),
    };
  });
}

export function countLedgerEffects(
  events: readonly P99LedgerEvent[],
  principalId: string,
): number {
  let count = 0;
  for (const event of events) {
    if (event.type !== "effect.recorded") continue;
    if (event.data?.["principalId"] === principalId) count += 1;
  }
  return count;
}
