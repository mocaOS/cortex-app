import { describe, expect, test } from "bun:test";
import {
  closedRequestRefsAt,
  eventKnowledgeAt,
  isEventActiveAt,
  isEventKnownAt,
  isWithinHalfOpen,
  resolveDecisionAt,
  type ClockEvent,
  type ClockQuery,
} from "../src/p52-clocks.ts";

const T0 = Date.UTC(2026, 11, 23, 9, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const T1 = T0 + HOUR;
const T2 = T0 + 2 * HOUR;
const T3 = T0 + 3 * HOUR;
const T4 = T0 + 4 * HOUR;

function handbook(): ClockEvent {
  return {
    id: "handbook-default",
    role: "default",
    subject: "workshop",
    setting: "reservation",
    ref: "handbook-2h",
    value: "2",
    unit: "hours",
    validAt: T0,
    invalidAt: T0 + DAY,
    recordedAt: T0,
  };
}

function query(asOfValid: number, asOfRecorded: number, subject = "workshop"): ClockQuery {
  return { subject, setting: "reservation", asOfValid, asOfRecorded };
}

// Independent frozen event sequence: approval arrives after the valid time starts.
function lateApprovalSequence(): ClockEvent[] {
  return [
    handbook(),
    {
      id: "request-1",
      role: "request",
      subject: "workshop",
      setting: "reservation",
      ref: "req-1",
      value: "6",
      unit: "hours",
      validAt: T1,
      recordedAt: T1,
    },
    {
      id: "grant-late",
      role: "grant",
      subject: "workshop",
      setting: "reservation",
      ref: "grant-late",
      value: "4",
      unit: "hours",
      validAt: T1,
      invalidAt: T0 + 5 * HOUR,
      recordedAt: T1,
      approvedAt: T2,
      approver: "facilities-lead",
    },
  ];
}

// Independent frozen event sequence: later approval replaces an earlier grant
// from a backdated effective instant, then yields after its own interval.
function backdatedCorrectionSequence(): ClockEvent[] {
  const replacementEnd = T3 + 30 * MIN;
  return [
    handbook(),
    {
      id: "grant-initial",
      role: "grant",
      subject: "workshop",
      setting: "reservation",
      ref: "grant-1",
      value: "4",
      unit: "hours",
      validAt: T1,
      invalidAt: T0 + 5 * HOUR,
      recordedAt: T1,
      approvedAt: T1,
      approver: "facilities-lead",
    },
    {
      id: "grant-correction",
      role: "grant",
      subject: "workshop",
      setting: "reservation",
      ref: "grant-2",
      target: "grant-1",
      value: "3",
      unit: "hours",
      validAt: T2,
      invalidAt: replacementEnd,
      recordedAt: T3 - 10 * MIN,
      approvedAt: T3,
      approver: "facilities-lead",
    },
  ];
}

// Independent frozen event sequence: exact half-open expiry of a grant.
function expirySequence(): ClockEvent[] {
  return [
    handbook(),
    {
      id: "grant-expiry",
      role: "grant",
      subject: "workshop",
      setting: "reservation",
      ref: "grant-expiry",
      value: "4",
      unit: "hours",
      validAt: T1,
      invalidAt: T2,
      recordedAt: T1 - 30 * MIN,
      approvedAt: T1,
      approver: "facilities-lead",
    },
  ];
}

// Independent frozen event sequences: denial closes a request, revocation
// removes the named grant from its effective valid instant once recorded.
function denialSequence(): ClockEvent[] {
  return [
    handbook(),
    {
      id: "request-1",
      role: "request",
      subject: "workshop",
      setting: "reservation",
      ref: "req-1",
      value: "6",
      unit: "hours",
      validAt: T1,
      recordedAt: T1,
    },
    {
      id: "grant-1",
      role: "grant",
      subject: "workshop",
      setting: "reservation",
      ref: "grant-1",
      value: "4",
      unit: "hours",
      validAt: T1,
      invalidAt: T4,
      recordedAt: T1,
      approvedAt: T1,
      approver: "facilities-lead",
    },
    {
      id: "deny-1",
      role: "deny",
      subject: "workshop",
      setting: "reservation",
      ref: "deny-1",
      target: "req-1",
      validAt: T2,
      recordedAt: T2,
      approvedAt: T2,
      approver: "facilities-lead",
    },
  ];
}

function revocationSequence(): ClockEvent[] {
  return [
    handbook(),
    {
      id: "request-1",
      role: "request",
      subject: "workshop",
      setting: "reservation",
      ref: "req-1",
      value: "6",
      unit: "hours",
      validAt: T1,
      recordedAt: T1,
    },
    {
      id: "grant-1",
      role: "grant",
      subject: "workshop",
      setting: "reservation",
      ref: "grant-1",
      value: "4",
      unit: "hours",
      validAt: T1,
      invalidAt: T4,
      recordedAt: T1,
      approvedAt: T1,
      approver: "facilities-lead",
    },
    {
      id: "revoke-1",
      role: "revoke",
      subject: "workshop",
      setting: "reservation",
      ref: "revoke-1",
      target: "grant-1",
      validAt: T2,
      recordedAt: T3 - 10 * MIN,
      approvedAt: T3,
      approver: "facilities-lead",
    },
  ];
}

// Independent frozen event sequence: two incompatible active approvals.
function conflictingGrantsSequence(): ClockEvent[] {
  return [
    handbook(),
    {
      id: "grant-a",
      role: "grant",
      subject: "workshop",
      setting: "reservation",
      ref: "grant-a",
      value: "4",
      unit: "hours",
      validAt: T1,
      invalidAt: T3,
      recordedAt: T1,
      approvedAt: T1,
      approver: "facilities-lead",
    },
    {
      id: "grant-b",
      role: "grant",
      subject: "workshop",
      setting: "reservation",
      ref: "grant-b",
      value: "5",
      unit: "hours",
      validAt: T1,
      invalidAt: T3,
      recordedAt: T1,
      approvedAt: T1,
      approver: "workshop-curator",
    },
  ];
}

describe("p52 clocks — half-open boundaries on both clocks", () => {
  test("default validity and recorded boundaries are exact", () => {
    const book = handbook();
    expect(isWithinHalfOpen(T0, T0, T0 + DAY)).toBe(true);
    expect(isWithinHalfOpen(T0 - 1, T0, T0 + DAY)).toBe(false);
    expect(isWithinHalfOpen(T0 + DAY - 1, T0, T0 + DAY)).toBe(true);
    expect(isWithinHalfOpen(T0 + DAY, T0, T0 + DAY)).toBe(false);
    expect(isEventActiveAt(book, T0)).toBe(true);
    expect(isEventActiveAt(book, T0 - 1)).toBe(false);
    expect(isEventActiveAt(book, T0 + DAY)).toBe(false);
    expect(isEventKnownAt(book, T0)).toBe(true);
    expect(isEventKnownAt(book, T0 - 1)).toBe(false);
    expect(eventKnowledgeAt(book)).toBe(T0);
  });

  test("late approval is unknown before the approval instant and known at it", () => {
    const events = lateApprovalSequence();
    const grant = events[2]!;

    expect(eventKnowledgeAt(grant)).toBe(T2);
    expect(isEventKnownAt(grant, T2 - 1)).toBe(false);
    expect(isEventKnownAt(grant, T2)).toBe(true);

    // Valid time is already inside the grant, recorded time is before approval.
    expect(resolveDecisionAt(events, query(T1 + 30 * MIN, T2 - 1))).toEqual({
      state: "supported",
      role: "default",
      value: "2",
      unit: "hours",
      basis: [events[0]!],
    });
    expect(resolveDecisionAt(events, query(T1 + 30 * MIN, T1))).toMatchObject({
      state: "supported",
      role: "default",
      value: "2",
    });
    // Exact approval instant is knowledge-inclusive.
    expect(resolveDecisionAt(events, query(T1 + 30 * MIN, T2))).toEqual({
      state: "supported",
      role: "grant",
      value: "4",
      unit: "hours",
      basis: [grant],
    });
    // Valid clock start boundary on the same grant.
    expect(resolveDecisionAt(events, query(T1, T2))).toMatchObject({
      state: "supported",
      role: "grant",
      value: "4",
    });
    expect(resolveDecisionAt(events, query(T1 - 1, T2))).toMatchObject({
      state: "supported",
      role: "default",
      value: "2",
    });
  });

  test("backdated correction applies only after it is recorded and inside its valid interval", () => {
    const events = backdatedCorrectionSequence();
    const initial = events[1]!;
    const correction = events[2]!;

    expect(eventKnowledgeAt(correction)).toBe(T3);
    expect(isEventKnownAt(correction, T3 - 1)).toBe(false);
    expect(isEventKnownAt(correction, T3)).toBe(true);

    // Backdated valid start T2, but recorded before correction approval: 4.
    expect(resolveDecisionAt(events, query(T2, T3 - 1))).toEqual({
      state: "supported",
      role: "grant",
      value: "4",
      unit: "hours",
      basis: [initial],
    });
    // Exact correction approval instant: replacement controls from backdated T2.
    expect(resolveDecisionAt(events, query(T2, T3))).toEqual({
      state: "supported",
      role: "grant",
      value: "3",
      unit: "hours",
      basis: [correction],
    });
    // One millisecond before the backdated valid start, the earlier grant holds.
    expect(resolveDecisionAt(events, query(T2 - 1, T3))).toEqual({
      state: "supported",
      role: "grant",
      value: "4",
      unit: "hours",
      basis: [initial],
    });
    // Replacement controls only its own interval; it does not extend or erase
    // the earlier grant's remaining interval.
    expect(resolveDecisionAt(events, query(T3 + 30 * MIN - 1, T3 + 30 * MIN))).toEqual({
      state: "supported",
      role: "grant",
      value: "3",
      unit: "hours",
      basis: [correction],
    });
    expect(resolveDecisionAt(events, query(T3 + 30 * MIN, T3 + 30 * MIN))).toEqual({
      state: "supported",
      role: "grant",
      value: "4",
      unit: "hours",
      basis: [initial],
    });
    // While the replacement is active it suppresses the older grant only there.
    expect(resolveDecisionAt(events, query(T1 + 30 * MIN, T3))).toEqual({
      state: "supported",
      role: "grant",
      value: "4",
      unit: "hours",
      basis: [initial],
    });
    expect(resolveDecisionAt(events, query(T0 + 5 * HOUR, T3))).toEqual({
      state: "supported",
      role: "default",
      value: "2",
      unit: "hours",
      basis: [events[0]!],
    });
  });

  test("expiry is exact on both half-open clock boundaries", () => {
    const events = expirySequence();
    const grant = events[1]!;

    expect(eventKnowledgeAt(grant)).toBe(T1);
    expect(isEventKnownAt(grant, T1 - 1)).toBe(false);
    expect(isEventKnownAt(grant, T1)).toBe(true);
    expect(isEventActiveAt(grant, T1)).toBe(true);
    expect(isEventActiveAt(grant, T1 - 1)).toBe(false);
    expect(isEventActiveAt(grant, T2 - 1)).toBe(true);
    expect(isEventActiveAt(grant, T2)).toBe(false);

    expect(resolveDecisionAt(events, query(T1, T1))).toEqual({
      state: "supported",
      role: "grant",
      value: "4",
      unit: "hours",
      basis: [grant],
    });
    expect(resolveDecisionAt(events, query(T1, T1 - 1))).toMatchObject({
      state: "supported",
      role: "default",
      value: "2",
    });
    expect(resolveDecisionAt(events, query(T2 - 1, T1))).toEqual({
      state: "supported",
      role: "grant",
      value: "4",
      unit: "hours",
      basis: [grant],
    });
    expect(resolveDecisionAt(events, query(T2, T1))).toEqual({
      state: "supported",
      role: "default",
      value: "2",
      unit: "hours",
      basis: [events[0]!],
    });
    expect(resolveDecisionAt(events, query(T2, T3))).toMatchObject({
      state: "supported",
      role: "default",
      value: "2",
    });
  });

  test("denial closes the named request without revoking a grant", () => {
    const events = denialSequence();
    const grant = events[2]!;

    const afterDeny = resolveDecisionAt(events, query(T2, T2));
    expect(afterDeny).toEqual({
      state: "supported",
      role: "grant",
      value: "4",
      unit: "hours",
      basis: [grant],
    });
    expect(closedRequestRefsAt(events, query(T2, T2))).toEqual(["req-1"]);
    expect(closedRequestRefsAt(events, query(T2 - 1, T2))).toEqual([]);
    expect(closedRequestRefsAt(events, query(T2, T2 - 1))).toEqual([]);

    // An unapproved denial cannot close the request or affect the grant.
    const unapproved = events.map((event) =>
      event.role === "deny" ? { ...event, approvedAt: undefined } : event,
    );
    expect(eventKnowledgeAt(unapproved[3]!)).toBeUndefined();
    expect(closedRequestRefsAt(unapproved, query(T2, T3))).toEqual([]);
    expect(resolveDecisionAt(unapproved, query(T2, T3))).toMatchObject({
      state: "supported",
      role: "grant",
      value: "4",
    });

    // Even a denial naming a grant ref closes no request and removes no grant.
    const misdirected = events.map((event) =>
      event.role === "deny" ? { ...event, target: "grant-1" } : event,
    );
    expect(closedRequestRefsAt(misdirected, query(T2, T2))).toEqual([]);
    expect(resolveDecisionAt(misdirected, query(T2, T2))).toEqual({
      state: "supported",
      role: "grant",
      value: "4",
      unit: "hours",
      basis: [grant],
    });
  });

  test("revocation removes the named grant from its effective valid time once recorded", () => {
    const events = revocationSequence();
    const grant = events[2]!;
    const revoke = events[3]!;

    expect(eventKnowledgeAt(revoke)).toBe(T3);
    // Effective valid instant T2 is past, but revocation is not yet recorded.
    expect(resolveDecisionAt(events, query(T2, T3 - 1))).toEqual({
      state: "supported",
      role: "grant",
      value: "4",
      unit: "hours",
      basis: [grant],
    });
    // At the recorded approval instant, revocation applies to effective T2.
    expect(resolveDecisionAt(events, query(T2, T3))).toEqual({
      state: "supported",
      role: "default",
      value: "2",
      unit: "hours",
      basis: [events[0]!],
    });
    // Before the revocation effective valid time, the grant still holds.
    expect(resolveDecisionAt(events, query(T2 - 1, T3))).toEqual({
      state: "supported",
      role: "grant",
      value: "4",
      unit: "hours",
      basis: [grant],
    });
    expect(closedRequestRefsAt(events, query(T3, T3))).toEqual([]);
    expect(resolveDecisionAt(events, query(T3, T3))).toMatchObject({
      state: "supported",
      role: "default",
      value: "2",
    });
  });

  test("two active incompatible grants are contested, with both positions and no value", () => {
    const events = conflictingGrantsSequence();
    const grantA = events[1]!;
    const grantB = events[2]!;

    const decision = resolveDecisionAt(events, query(T2, T2));
    expect(decision).toEqual({
      state: "contested",
      reason: "conflict",
      alternatives: [grantA, grantB],
    });
    expect("value" in decision).toBe(false);
    expect(decision.state === "contested" && decision.alternatives.map((e) => e.id)).toEqual([
      "grant-a",
      "grant-b",
    ]);

    // Input order does not change the resolved alternatives.
    const reversed = resolveDecisionAt([...events].reverse(), query(T2, T2));
    expect(reversed).toEqual(decision);

    // Exact expiry boundary ends the conflict.
    expect(resolveDecisionAt(events, query(T3 - 1, T2))).toEqual(decision);
    expect(resolveDecisionAt(events, query(T3, T2))).toMatchObject({
      state: "supported",
      role: "default",
      value: "2",
    });

    // One grant expiring resolves to the remaining grant at the exact boundary.
    const shortened = events.map((event) =>
      event.id === "grant-a" ? { ...event, invalidAt: T2 } : event,
    );
    expect(resolveDecisionAt(shortened, query(T2 - 1, T2))).toEqual({
      state: "contested",
      reason: "conflict",
      alternatives: [shortened[1]!, grantB],
    });
    expect(resolveDecisionAt(shortened, query(T2, T2))).toEqual({
      state: "supported",
      role: "grant",
      value: "5",
      unit: "hours",
      basis: [grantB],
    });

    // Positive control: identical value/unit grants are compatible.
    const compatible = events.map((event) =>
      event.id === "grant-b" ? { ...event, value: "4" } : event,
    );
    expect(resolveDecisionAt(compatible, query(T2, T2))).toEqual({
      state: "supported",
      role: "grant",
      value: "4",
      unit: "hours",
      basis: [grantA, { ...grantB, value: "4" }],
    });

    // Same numeric value in another unit is still incompatible.
    const unitConflict = events.map((event) =>
      event.id === "grant-b" ? { ...event, value: "4", unit: "minutes" } : event,
    );
    expect(resolveDecisionAt(unitConflict, query(T2, T2))).toMatchObject({
      state: "contested",
      reason: "conflict",
    });
  });

  test("negative controls: request alone, unapproved grant, scope isolation, empty intervals", () => {
    const book = handbook();
    const requestOnly: ClockEvent[] = [
      book,
      {
        id: "request-only",
        role: "request",
        subject: "workshop",
        setting: "reservation",
        ref: "req-only",
        value: "6",
        unit: "hours",
        validAt: T1,
        recordedAt: T1,
      },
    ];
    expect(resolveDecisionAt(requestOnly, query(T1 + MIN, T1 + MIN))).toEqual({
      state: "supported",
      role: "default",
      value: "2",
      unit: "hours",
      basis: [book],
    });

    const noDefault: ClockEvent[] = [
      {
        id: "request-only",
        role: "request",
        subject: "workshop",
        setting: "reservation",
        ref: "req-only",
        value: "6",
        unit: "hours",
        validAt: T1,
        recordedAt: T1,
      },
    ];
    expect(resolveDecisionAt(noDefault, query(T1, T1))).toEqual({
      state: "unknown",
      reason: "missing_support",
    });

    const privateGrant: ClockEvent[] = [
      book,
      {
        id: "grant-unapproved",
        role: "grant",
        subject: "workshop",
        setting: "reservation",
        ref: "grant-unapproved",
        value: "6",
        unit: "hours",
        validAt: T1,
        recordedAt: T1,
        approver: "facilities-lead",
      },
    ];
    expect(eventKnowledgeAt(privateGrant[1]!)).toBeUndefined();
    expect(resolveDecisionAt(privateGrant, query(T1, T4))).toMatchObject({
      state: "supported",
      role: "default",
      value: "2",
    });

    const scoped = expirySequence();
    expect(resolveDecisionAt(scoped, query(T1, T1, "project-b"))).toEqual({
      state: "unknown",
      reason: "missing_support",
    });

    const emptyInterval: ClockEvent[] = [
      {
        id: "bad-interval",
        role: "grant",
        subject: "workshop",
        setting: "reservation",
        ref: "bad-interval",
        value: "4",
        unit: "hours",
        validAt: T2,
        invalidAt: T2,
        recordedAt: T1,
        approvedAt: T1,
        approver: "facilities-lead",
      },
    ];
    expect(isEventActiveAt(emptyInterval[0]!, T2)).toBe(false);
    expect(resolveDecisionAt(emptyInterval, query(T2, T1))).toEqual({
      state: "unknown",
      reason: "missing_support",
    });
    expect(resolveDecisionAt(emptyInterval, query(Number.NaN, T1))).toEqual({
      state: "unknown",
      reason: "missing_support",
    });
  });
});
