/**
 * Wave 52 §4.1 — pure clock resolution for decision events.
 *
 * Events are plain data pinned to UTC milliseconds. Two clocks are evaluated
 * independently and both use half-open change boundaries:
 *
 *  - valid time: an event applies while `validAt <= asOfValid < invalidAt`
 *    (`invalidAt` omitted means open-ended);
 *  - recorded time: an event is known once its knowledge instant is reached,
 *    i.e. `knowledgeAt <= asOfRecorded`. For `grant`, `deny` and `revoke` the
 *    knowledge instant is `max(recordedAt, approvedAt)` and a missing
 *    `approvedAt` means the event is not yet approved and therefore unknown.
 *
 * `request` documents intent and never supplies an answer value. `deny`
 * closes the named `request` ref and never removes a grant. `revoke` removes
 * the named `grant` ref from its effective valid time once known. A `grant`
 * whose `target` names another grant is an explicit replacement: it controls
 * only its own validity interval and suppresses the targeted grant there.
 * Equally authoritative incompatible active grants remain contested.
 */

export type DecisionRole = "default" | "request" | "grant" | "deny" | "revoke";

export interface ClockEvent {
  id: string;
  role: DecisionRole;
  subject: string;
  setting: string;
  ref: string;
  value?: string;
  unit?: string;
  target?: string;
  validAt: number;
  invalidAt?: number;
  recordedAt: number;
  approvedAt?: number;
  approver?: string;
}

export interface ClockQuery {
  subject: string;
  setting: string;
  asOfValid: number;
  asOfRecorded: number;
}

export interface SupportedClockDecision {
  state: "supported";
  role: "default" | "grant";
  value: string;
  unit?: string;
  basis: ClockEvent[];
}

export interface ContestedClockDecision {
  state: "contested";
  reason: "conflict";
  alternatives: ClockEvent[];
}

export interface UnknownClockDecision {
  state: "unknown";
  reason: "missing_support";
}

export type ClockDecision =
  | SupportedClockDecision
  | ContestedClockDecision
  | UnknownClockDecision;

const APPROVAL_ROLES: ReadonlySet<DecisionRole> = new Set(["grant", "deny", "revoke"]);

/** Roles whose effective knowledge requires an explicit approval instant. */
export function roleRequiresApproval(role: DecisionRole): boolean {
  return APPROVAL_ROLES.has(role);
}

/**
 * First recorded-clock instant at which an event can be used, or `undefined`
 * when the event lacks a finite approval instant required by its role.
 */
export function eventKnowledgeAt(
  event: Pick<ClockEvent, "role" | "recordedAt" | "approvedAt">,
): number | undefined {
  if (!Number.isFinite(event.recordedAt)) return undefined;
  if (!APPROVAL_ROLES.has(event.role)) return event.recordedAt;
  if (event.approvedAt === undefined || !Number.isFinite(event.approvedAt)) return undefined;
  return Math.max(event.recordedAt, event.approvedAt);
}

/** Recorded-clock check: knowledge is available from its instant onward. */
export function isEventKnownAt(
  event: Pick<ClockEvent, "role" | "recordedAt" | "approvedAt">,
  asOfRecorded: number,
): boolean {
  if (!Number.isFinite(asOfRecorded)) return false;
  const knownAt = eventKnowledgeAt(event);
  return knownAt !== undefined && knownAt <= asOfRecorded;
}

/** Half-open valid-time interval check: `[validAt, invalidAt)`. */
export function isWithinHalfOpen(
  at: number,
  validAt: number,
  invalidAt?: number,
): boolean {
  if (!Number.isFinite(at) || !Number.isFinite(validAt)) return false;
  if (at < validAt) return false;
  if (invalidAt === undefined) return true;
  return Number.isFinite(invalidAt) && at < invalidAt;
}

/** Valid-clock check for an event at a pinned valid instant. */
export function isEventActiveAt(
  event: Pick<ClockEvent, "validAt" | "invalidAt">,
  asOfValid: number,
): boolean {
  return isWithinHalfOpen(asOfValid, event.validAt, event.invalidAt);
}

function compareById(a: ClockEvent, b: ClockEvent): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function hasAnswerValue(event: ClockEvent): event is ClockEvent & { value: string } {
  return typeof event.value === "string" && event.value.trim().length > 0;
}

function answerGroups(events: ClockEvent[]): ClockEvent[][] {
  const groups = new Map<string, ClockEvent[]>();
  for (const event of events) {
    const key = JSON.stringify([event.value, event.unit ?? null]);
    const group = groups.get(key);
    if (group) group.push(event);
    else groups.set(key, [event]);
  }
  return [...groups.values()];
}

function supportedDecision(
  role: "default" | "grant",
  basis: ClockEvent[],
): SupportedClockDecision {
  const first = basis[0]!;
  const decision: SupportedClockDecision = {
    state: "supported",
    role,
    value: first.value!,
    basis,
  };
  if (first.unit !== undefined) decision.unit = first.unit;
  return decision;
}

/**
 * Resolve the decision in force for one subject and setting at a query that
 * pins both clocks once. Pure: input events are never mutated.
 */
export function resolveDecisionAt(
  events: readonly ClockEvent[],
  query: ClockQuery,
): ClockDecision {
  const applicable = events
    .filter(
      (event) =>
        event.subject === query.subject &&
        event.setting === query.setting &&
        isEventActiveAt(event, query.asOfValid) &&
        isEventKnownAt(event, query.asOfRecorded),
    )
    .slice()
    .sort(compareById);

  const revokedRefs = new Set<string>();
  for (const event of applicable) {
    if (event.role === "revoke" && event.target !== undefined) revokedRefs.add(event.target);
  }

  let grants = applicable.filter(
    (event) => event.role === "grant" && !revokedRefs.has(event.ref),
  );

  const replacedRefs = new Set<string>();
  for (const grant of grants) {
    if (grant.target !== undefined && grant.target !== grant.ref) {
      replacedRefs.add(grant.target);
    }
  }
  grants = grants.filter((grant) => !replacedRefs.has(grant.ref)).filter(hasAnswerValue);

  const grantGroups = answerGroups(grants);
  if (grantGroups.length > 1) {
    return { state: "contested", reason: "conflict", alternatives: grants };
  }
  if (grantGroups.length === 1) {
    return supportedDecision("grant", grantGroups[0]!);
  }

  const defaults = applicable.filter(
    (event) => event.role === "default" && hasAnswerValue(event),
  );
  const defaultGroups = answerGroups(defaults);
  if (defaultGroups.length > 1) {
    return { state: "contested", reason: "conflict", alternatives: defaults };
  }
  if (defaultGroups.length === 1) {
    return supportedDecision("default", defaultGroups[0]!);
  }

  return { state: "unknown", reason: "missing_support" };
}

/**
 * Request refs explicitly closed by an effective denial at the pinned clocks.
 * Denials never act on grants, and disappearance/recency never implies one.
 */
export function closedRequestRefsAt(
  events: readonly ClockEvent[],
  query: ClockQuery,
): string[] {
  const applicable = events.filter(
    (event) =>
      event.subject === query.subject &&
      event.setting === query.setting &&
      isEventActiveAt(event, query.asOfValid) &&
      isEventKnownAt(event, query.asOfRecorded),
  );
  const requestRefs = new Set(
    applicable.filter((event) => event.role === "request").map((event) => event.ref),
  );
  return [...new Set(
    applicable
      .filter((event) => event.role === "deny")
      .map((event) => event.target)
      .filter((target): target is string => target !== undefined && requestRefs.has(target)),
  )].sort();
}
