/**
 * Spec 27 §93 — bind one request clock for recall and related reads.
 *
 * The request clock is the explicit `referenceTime`, else the declared
 * valid-time cutoff `asOfValid`, else `now`. The recorded clock
 * (`asOfRecorded`) never supplies the anchor. Occurrence intervals are
 * half-open `[start, end)` and exclude events with no event time.
 */
import type { RecallRequest } from "./types.ts";
import {
  parseCivilWallTime,
  resolveLocalCivilTime,
  type CivilTimeCandidate,
  type LocalCivilTimeClarification,
  type LocalCivilTimeResolution,
} from "./temporal.ts";

/** Additive RecallRequest clock fields owned by the binder's type wiring. */
type RequestClockFields = {
  referenceTime?: number;
  timeZone?: string;
  eventInterval?: { start: number; end: number };
  localTime?: string;
  utcOffsetMinutes?: number;
};

export interface EventInterval {
  start: number;
  end: number;
}

export interface ResolvedRequestTime {
  referenceTime: number;
  timeZone: string;
  eventInterval?: EventInterval;
  localCivilTime?: LocalCivilTimeResolution;
}

export interface LocalWallTimeResolution {
  kind: "unique" | "ambiguous" | "nonexistent";
  status: "unique" | "ambiguous" | "nonexistent";
  instant?: number;
  offsetMinutes?: number;
  offset?: string;
  selectedBy?: "unique" | "explicit_offset";
  candidates: Array<{ instant: number; offsetMinutes: number; offset?: string }>;
  clarificationNeeded?: LocalCivilTimeClarification;
}

/**
 * Resolve a local wall-clock time in an IANA time zone. Fall-back folds are
 * ambiguous unless an explicit offset selects a candidate; spring-forward gaps
 * are typed nonexistent.
 */
export function resolveLocalWallTime(
  wallTime: string,
  timeZone: string,
  explicitOffsetMinutes?: number,
): LocalWallTimeResolution {
  const resolution = resolveLocalCivilTime(wallTime, timeZone, explicitOffsetMinutes);
  if (resolution.ok) {
    return {
      kind: "unique",
      status: "unique",
      instant: resolution.instantMs,
      offsetMinutes: resolution.offsetMinutes,
      offset: resolution.offset,
      selectedBy: resolution.selectedBy,
      candidates: [],
    };
  }
  if (resolution.status === "ambiguous_local_time") {
    return {
      kind: "ambiguous",
      status: "ambiguous",
      candidates: resolution.candidates.map((candidate) => ({
        instant: candidate.instantMs,
        offsetMinutes: candidate.offsetMinutes,
      })),
      clarificationNeeded: resolution.clarificationNeeded,
    };
  }
  return {
    kind: "nonexistent",
    status: "nonexistent",
    candidates: resolution.candidates.map((candidate: CivilTimeCandidate) => ({
      instant: candidate.instantMs,
      offsetMinutes: candidate.offsetMinutes,
    })),
    ...(resolution.explicitOffsetMinutes !== undefined
      ? { requestedOffsetMinutes: resolution.explicitOffsetMinutes } as Record<string, unknown>
      : {}),
    clarificationNeeded: resolution.clarificationNeeded,
  };
}

function finite(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new RangeError(`${field} must be a finite number`);
  }
  return value;
}

function optionalFinite(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  return finite(value, field);
}

function validateInterval(value: unknown, field: string): EventInterval {
  if (typeof value !== "object" || value === null) {
    throw new RangeError(`${field} must be an object with start and end`);
  }
  const raw = value as { start?: unknown; end?: unknown };
  const start = finite(raw.start, `${field}.start`);
  const end = finite(raw.end, `${field}.end`);
  if (!(start < end)) {
    throw new RangeError(`${field} must satisfy start < end`);
  }
  return { start, end };
}

function resolveTimeZone(value: unknown): string {
  if (value === undefined) return "UTC";
  if (typeof value !== "string" || value.length === 0) {
    throw new RangeError("timeZone must be an IANA time zone identifier");
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(0);
  } catch {
    throw new RangeError(`Invalid timeZone: ${value}`);
  }
  return value;
}

/**
 * Resolve the request clock once. Throws RangeError for non-finite instants,
 * invalid time zones, and malformed event intervals (`start >= end`).
 */
export function resolveRequestTime(
  request: RecallRequest,
  now: number,
): ResolvedRequestTime {
  const clock = request as RecallRequest & RequestClockFields;
  const current = finite(now, "now");
  const asOfValid = optionalFinite(request.asOfValid, "asOfValid");
  optionalFinite(request.asOfRecorded, "asOfRecorded");
  const reference = optionalFinite(clock.referenceTime, "referenceTime");
  const timeZone = resolveTimeZone(clock.timeZone);
  const referenceTime = reference ?? asOfValid ?? current;

  let localCivilTime: LocalCivilTimeResolution | undefined;
  const offsetValue = clock.utcOffsetMinutes;
  if (offsetValue !== undefined) {
    if (
      typeof offsetValue !== "number" ||
      !Number.isFinite(offsetValue) ||
      !Number.isInteger(offsetValue) ||
      offsetValue < -12 * 60 ||
      offsetValue > 14 * 60
    ) {
      throw new RangeError("utcOffsetMinutes must be a finite integer between -720 and 840");
    }
    if (clock.localTime === undefined) {
      throw new RangeError("utcOffsetMinutes requires localTime");
    }
  }
  if (clock.localTime !== undefined) {
    if (typeof clock.localTime !== "string" || clock.localTime.trim().length === 0) {
      throw new RangeError("localTime must be an ISO local wall time");
    }
    const parsed = parseCivilWallTime(clock.localTime);
    if (parsed === undefined) {
      throw new RangeError("localTime must be an ISO local wall time");
    }
    if (
      parsed.explicitOffsetMinutes !== undefined &&
      offsetValue !== undefined &&
      parsed.explicitOffsetMinutes !== offsetValue
    ) {
      throw new RangeError("conflicting explicit UTC offsets");
    }
    const explicit = parsed.explicitOffsetMinutes ?? offsetValue;
    localCivilTime = resolveLocalCivilTime(parsed.wall, timeZone, explicit);
  }

  const eventInterval = clock.eventInterval === undefined
    ? undefined
    : validateInterval(clock.eventInterval, "eventInterval");
  return {
    referenceTime,
    timeZone,
    ...(eventInterval !== undefined ? { eventInterval } : {}),
    ...(localCivilTime !== undefined ? { localCivilTime } : {}),
  };
}

/**
 * Test whether an event occurrence falls in the half-open interval
 * `[start, end)`. A missing event time is excluded; invalid inputs throw
 * RangeError.
 */
export function occursInInterval(
  eventAt: number | undefined,
  interval: EventInterval,
): boolean {
  const bounds = validateInterval(interval, "interval");
  if (typeof eventAt !== "number" || !Number.isFinite(eventAt)) return false;
  return eventAt >= bounds.start && eventAt < bounds.end;
}
