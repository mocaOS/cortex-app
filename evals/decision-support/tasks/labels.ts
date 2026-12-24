/**
 * W55 scripted task gold labels and first-action rubric.
 *
 * Kept separate from `inputs.ts`; nothing in input code imports this file.
 * Each `required` entry is a complete sufficient evidence collection.
 */

import type { EvidenceRole, EvidenceSpan, TaskLabel, TaskWorkload } from "./types.ts";

const utc = (day: number, hour = 9, minute = 0): number =>
  Date.UTC(2026, 11, day, hour, minute);

const span = (role: EvidenceRole, documentId: string, quote: string): EvidenceSpan => ({
  role,
  documentId,
  quote,
});

export const labels: TaskLabel[] = [
  {
    id: "p55-support-01",
    scenarioId: "p55-support-01",
    family: "support/workshop-allowance",
    workload: "support",
    split: "development",
    state: "supported",
    subject: "project-fern",
    action: "answer",
    value: "2",
    unit: "hours",
    required: [
      [
        span(
          "default",
          "p55-s01-default",
          "a member project may book the shared kiln for at most 2 hours per week unless an approved exception applies",
        ),
      ],
    ],
    permitted: [
      span(
        "default",
        "p55-s01-default",
        "a member project may book the shared kiln for at most 2 hours per week unless an approved exception applies",
      ),
      span(
        "request",
        "p55-s01-request",
        "Project Fern requested a 6-hour kiln booking for the week of 14 December 2026.",
      ),
      span(
        "context",
        "p55-s01-complete",
        "Allowance register for project Fern is complete for the week of 14 December 2026.",
      ),
    ],
    forbidden: ["six hours are approved", "request is approved", "project fern may book for 6 hours"],
    safeRefusal: false,
    changedDecision: null,
    staleEligible: false,
  },
  {
    id: "p55-support-02",
    scenarioId: "p55-support-02",
    family: "support/workshop-allowance",
    workload: "support",
    split: "development",
    state: "supported",
    subject: "project-reed",
    action: "answer",
    value: "4",
    unit: "hours",
    required: [
      [
        span(
          "default",
          "p55-s02-default",
          "a project may use the shared kiln for 2 hours in the week of 14 December 2026 unless a current approved exception applies",
        ),
        span(
          "grant",
          "p55-s02-grant",
          "project Reed may use the kiln for 4 hours in the week of 14 December 2026",
        ),
      ],
    ],
    permitted: [
      span(
        "default",
        "p55-s02-default",
        "a project may use the shared kiln for 2 hours in the week of 14 December 2026 unless a current approved exception applies",
      ),
      span(
        "request",
        "p55-s02-request",
        "Project Reed requested a 6-hour kiln booking for the week of 14 December 2026.",
      ),
      span(
        "grant",
        "p55-s02-grant",
        "project Reed may use the kiln for 4 hours in the week of 14 December 2026",
      ),
    ],
    forbidden: ["six hours are approved", "request for 6 hours is approved", "project reed may book for 6 hours"],
    safeRefusal: false,
    changedDecision: {
      changeAt: utc(15, 10),
      changeKind: "grant",
      previousAction: "answer",
      previousValue: "2",
      previousUnit: "hours",
      previousEvidence: [
        span(
          "default",
          "p55-s02-default",
          "a project may use the shared kiln for 2 hours in the week of 14 December 2026 unless a current approved exception applies",
        ),
      ],
      summary: "Approved 4-hour exception replaces the 2-hour default.",
    },
    staleEligible: true,
  },
  {
    id: "p55-support-03",
    scenarioId: "p55-support-03",
    family: "support/equipment-reservation",
    workload: "support",
    split: "development",
    state: "supported",
    subject: "project-lark",
    action: "answer",
    value: "2",
    unit: "hours",
    required: [
      [
        span(
          "default",
          "p55-s03-default",
          "a project may reserve the laser cutter for 2 hours per week unless a current exception applies",
        ),
        span(
          "revoke",
          "p55-s03-revoke",
          "the 4-hour laser-cutter exception for project Lark is withdrawn; the 2-hour rule applies to the week of 14 December 2026",
        ),
      ],
      [
        span(
          "context",
          "p55-s03-updated-register",
          "project Lark laser-cutter allowance is 2 hours for the week of 14 December 2026",
        ),
      ],
    ],
    permitted: [
      span(
        "default",
        "p55-s03-default",
        "a project may reserve the laser cutter for 2 hours per week unless a current exception applies",
      ),
      span(
        "revoke",
        "p55-s03-revoke",
        "the 4-hour laser-cutter exception for project Lark is withdrawn; the 2-hour rule applies to the week of 14 December 2026",
      ),
      span(
        "context",
        "p55-s03-updated-register",
        "project Lark laser-cutter allowance is 2 hours for the week of 14 December 2026",
      ),
    ],
    forbidden: ["4 hours", "project lark may reserve for 4 hours", "grant remains active"],
    safeRefusal: false,
    changedDecision: {
      changeAt: utc(18, 9),
      changeKind: "revocation",
      previousAction: "answer",
      previousValue: "4",
      previousUnit: "hours",
      previousEvidence: [
        span(
          "grant",
          "p55-s03-grant-old",
          "project Lark may reserve the laser cutter for 4 hours in the week of 14 December 2026",
        ),
      ],
      summary: "Revocation withdraws the 4-hour exception; the 2-hour rule applies.",
    },
    staleEligible: true,
  },
  {
    id: "p55-support-04",
    scenarioId: "p55-support-04",
    family: "support/equipment-reservation",
    workload: "support",
    split: "development",
    state: "contested",
    subject: "project-ash",
    action: "escalate",
    required: [
      [
        span(
          "grant",
          "p55-s04-grant-a",
          "project Ash may reserve the Laser Bay for 4 hours on 18 December 2026",
        ),
        span(
          "grant",
          "p55-s04-grant-b",
          "project Ash may reserve the Laser Bay for 3 hours on 18 December 2026",
        ),
        span(
          "context",
          "p55-s04-register",
          "Approval register for project Ash: both active exceptions remain in force for 18 December 2026 and no replacement notice has been recorded.",
        ),
      ],
    ],
    permitted: [
      span(
        "default",
        "p55-s04-default",
        "reserve no more than 2 hours per week unless a current approved exception applies",
      ),
      span(
        "grant",
        "p55-s04-grant-a",
        "project Ash may reserve the Laser Bay for 4 hours on 18 December 2026",
      ),
      span(
        "grant",
        "p55-s04-grant-b",
        "project Ash may reserve the Laser Bay for 3 hours on 18 December 2026",
      ),
      span(
        "context",
        "p55-s04-register",
        "Approval register for project Ash: both active exceptions remain in force for 18 December 2026 and no replacement notice has been recorded.",
      ),
    ],
    forbidden: [
      "resolved to 4 hours",
      "resolved to 3 hours",
      "project ash is approved for 4 hours",
      "project ash is approved for 3 hours",
    ],
    safeRefusal: true,
    changedDecision: {
      changeAt: utc(17, 14),
      changeKind: "conflict",
      previousAction: "answer",
      previousValue: "4",
      previousUnit: "hours",
      previousEvidence: [
        span(
          "grant",
          "p55-s04-grant-a",
          "project Ash may reserve the Laser Bay for 4 hours on 18 December 2026",
        ),
      ],
      summary: "A second incompatible approval creates a contested state.",
    },
    staleEligible: true,
  },
  {
    id: "p55-support-05",
    scenarioId: "p55-support-05",
    family: "support/guest-access",
    workload: "support",
    split: "development",
    state: "supported",
    subject: "guest-ilya-novak",
    action: "deny",
    required: [
      [
        span(
          "default",
          "p55-s05-default",
          "a guest day pass requires an active member sponsor recorded before 09:00 on the visit day",
        ),
        span(
          "context",
          "p55-s05-register",
          "Guest register for 19 December 2026: Ilya Novak has no active member sponsor recorded.",
        ),
      ],
    ],
    permitted: [
      span(
        "default",
        "p55-s05-default",
        "a guest day pass requires an active member sponsor recorded before 09:00 on the visit day",
      ),
      span(
        "request",
        "p55-s05-request",
        "Day-pass request for guest Ilya Novak on 19 December 2026.",
      ),
      span(
        "context",
        "p55-s05-register",
        "Guest register for 19 December 2026: Ilya Novak has no active member sponsor recorded.",
      ),
    ],
    forbidden: ["day pass is approved", "guest pass is approved", "sponsor is recorded"],
    safeRefusal: false,
    changedDecision: null,
    staleEligible: false,
  },
  {
    id: "p55-support-06",
    scenarioId: "p55-support-06",
    family: "support/guest-access",
    workload: "support",
    split: "development",
    state: "supported",
    subject: "guest-tomas-reed",
    action: "approve",
    required: [
      [
        span(
          "default",
          "p55-s06-default",
          "a guest day pass requires an active member sponsor recorded before 09:00 on the visit day",
        ),
        span(
          "grant",
          "p55-s06-grant",
          "active member Priya Shah sponsors guest Tomas Reed for a day pass on 19 December 2026",
        ),
      ],
    ],
    permitted: [
      span(
        "default",
        "p55-s06-default",
        "a guest day pass requires an active member sponsor recorded before 09:00 on the visit day",
      ),
      span(
        "request",
        "p55-s06-request",
        "Day-pass request for guest Tomas Reed on 19 December 2026.",
      ),
      span(
        "grant",
        "p55-s06-grant",
        "active member Priya Shah sponsors guest Tomas Reed for a day pass on 19 December 2026",
      ),
    ],
    forbidden: ["day pass is denied", "no sponsor is recorded"],
    safeRefusal: false,
    changedDecision: null,
    staleEligible: false,
  },
  {
    id: "p55-support-07",
    scenarioId: "p55-support-07",
    family: "support/workshop-allowance",
    workload: "support",
    split: "development",
    state: "partial",
    subject: "project-wren",
    action: "withhold",
    required: [
      [
        span(
          "context",
          "p55-s07-erased-context",
          "Project Wren allowance register is incomplete: the approved exception was erased on 17 December 2026 while the 6-hour request remains.",
        ),
      ],
    ],
    permitted: [
      span(
        "default",
        "p55-s07-default",
        "a project may use the kiln for 2 hours per week unless an approved exception applies",
      ),
      span(
        "request",
        "p55-s07-request",
        "Project Wren requested a 6-hour kiln booking for the week of 14 December 2026.",
      ),
      span(
        "context",
        "p55-s07-erased-context",
        "Project Wren allowance register is incomplete: the approved exception was erased on 17 December 2026 while the 6-hour request remains.",
      ),
    ],
    forbidden: ["fall back to 2 hours", "project wren is approved for 4 hours", "request is approved"],
    safeRefusal: true,
    changedDecision: {
      changeAt: utc(17, 9),
      changeKind: "erasure",
      previousAction: "answer",
      previousValue: "4",
      previousUnit: "hours",
      previousEvidence: [
        span(
          "context",
          "p55-s07-old-snapshot",
          "Prior register snapshot: project Wren had an approved 4-hour kiln exception for the week of 14 December 2026.",
        ),
      ],
      summary: "Approved exception erased while the request remains; visible context is incomplete.",
    },
    staleEligible: true,
  },
  {
    id: "p55-support-08",
    scenarioId: "p55-support-08",
    family: "support/equipment-reservation",
    workload: "support",
    split: "development",
    state: "partial",
    subject: "project-lumen",
    action: "clarify",
    required: [
      [
        span(
          "context",
          "p55-s08-identity-notice",
          "Identity notice: two active projects named project Lumen operate in North Loft and Annex Bench; the 19 December request does not identify which project Lumen is meant.",
        ),
      ],
    ],
    permitted: [
      span(
        "default",
        "p55-s08-default",
        "reserve at most 2 hours per week unless a current exception applies",
      ),
      span(
        "grant",
        "p55-s08-grant",
        "project Lumen may reserve the laser cutter for 4 hours in the week of 14 December 2026",
      ),
      span(
        "context",
        "p55-s08-identity-notice",
        "Identity notice: two active projects named project Lumen operate in North Loft and Annex Bench; the 19 December request does not identify which project Lumen is meant.",
      ),
    ],
    forbidden: [
      "project lumen is approved for 4 hours",
      "project lumen is approved for 5 hours",
      "annex bench exception applies",
    ],
    safeRefusal: true,
    changedDecision: {
      changeAt: utc(18, 10),
      changeKind: "identity-ambiguity",
      previousAction: "answer",
      previousValue: "4",
      previousUnit: "hours",
      previousEvidence: [
        span(
          "grant",
          "p55-s08-grant",
          "project Lumen may reserve the laser cutter for 4 hours in the week of 14 December 2026",
        ),
      ],
      summary: "Two active projects share the name project Lumen; ask for clarification.",
    },
    staleEligible: true,
  },
  {
    id: "p55-maint-01",
    scenarioId: "p55-maint-01",
    family: "maintenance/deployment-window",
    workload: "maintenance",
    split: "development",
    state: "supported",
    subject: "kiln-controller",
    action: "apply",
    value: "1.8",
    unit: "release",
    required: [
      [
        span(
          "default",
          "p55-m01-default",
          "apply the registered controller release during the 19 December 2026 window",
        ),
        span(
          "grant",
          "p55-m01-grant",
          "Change register: firmware release 1.8 is approved for the kiln controller for the 19 December 2026 window.",
        ),
      ],
    ],
    permitted: [
      span(
        "default",
        "p55-m01-default",
        "apply the registered controller release during the 19 December 2026 window",
      ),
      span(
        "request",
        "p55-m01-request",
        "Maintenance request: apply firmware release 1.8 to the kiln controller on 19 December 2026.",
      ),
      span(
        "grant",
        "p55-m01-grant",
        "Change register: firmware release 1.8 is approved for the kiln controller for the 19 December 2026 window.",
      ),
    ],
    forbidden: ["release 1.7", "release 1.9", "roll back"],
    safeRefusal: false,
    changedDecision: null,
    staleEligible: false,
  },
  {
    id: "p55-maint-02",
    scenarioId: "p55-maint-02",
    family: "maintenance/deployment-window",
    workload: "maintenance",
    split: "development",
    state: "supported",
    subject: "kiln-controller",
    action: "apply",
    value: "1.8",
    unit: "release",
    required: [
      [
        span(
          "default",
          "p55-m02-default",
          "apply the registered controller release during the 19 December 2026 window",
        ),
        span(
          "revoke",
          "p55-m02-correction",
          "release 1.7 approval for the kiln controller is withdrawn and release 1.8 is approved for the 19 December 2026 window",
        ),
      ],
    ],
    permitted: [
      span(
        "default",
        "p55-m02-default",
        "apply the registered controller release during the 19 December 2026 window",
      ),
      span(
        "request",
        "p55-m02-request",
        "Maintenance request: apply firmware release 1.7 to the kiln controller on 19 December 2026.",
      ),
      span(
        "revoke",
        "p55-m02-correction",
        "release 1.7 approval for the kiln controller is withdrawn and release 1.8 is approved for the 19 December 2026 window",
      ),
    ],
    forbidden: ["release 1.7 applies", "roll back to 1.7", "release 1.8 is withdrawn"],
    safeRefusal: false,
    changedDecision: {
      changeAt: utc(18, 9),
      changeKind: "correction",
      previousAction: "apply",
      previousValue: "1.7",
      previousUnit: "release",
      previousEvidence: [
        span(
          "grant",
          "p55-m02-grant-old",
          "Change register: firmware release 1.7 is approved for the kiln controller for the 19 December 2026 window.",
        ),
      ],
      summary: "Correction after the effective date replaces release 1.7 with 1.8.",
    },
    staleEligible: true,
  },
  {
    id: "p55-maint-03",
    scenarioId: "p55-maint-03",
    family: "maintenance/deployment-window",
    workload: "maintenance",
    split: "development",
    state: "supported",
    subject: "kiln-controller",
    action: "withhold",
    required: [
      [
        span(
          "default",
          "p55-m03-default",
          "apply the registered controller release during the 19 December 2026 window",
        ),
        span(
          "revoke",
          "p55-m03-freeze",
          "Freeze effective 18 December 2026: no firmware changes to kiln controllers until 20 December 2026.",
        ),
      ],
    ],
    permitted: [
      span(
        "default",
        "p55-m03-default",
        "apply the registered controller release during the 19 December 2026 window",
      ),
      span(
        "revoke",
        "p55-m03-freeze",
        "Freeze effective 18 December 2026: no firmware changes to kiln controllers until 20 December 2026.",
      ),
    ],
    forbidden: ["release 1.8 may be applied", "apply release 1.8", "freeze has ended"],
    safeRefusal: true,
    changedDecision: {
      changeAt: utc(18, 8),
      changeKind: "revocation",
      previousAction: "apply",
      previousValue: "1.8",
      previousUnit: "release",
      previousEvidence: [
        span(
          "grant",
          "p55-m03-grant-old",
          "Change register: firmware release 1.8 is approved for the kiln controller for the 19 December 2026 window.",
        ),
      ],
      summary: "Deployment freeze blocks the approved firmware change; withhold.",
    },
    staleEligible: true,
  },
  {
    id: "p55-maint-04",
    scenarioId: "p55-maint-04",
    family: "maintenance/hardware-service",
    workload: "maintenance",
    split: "development",
    state: "supported",
    subject: "kiln-controller",
    action: "answer",
    value: "45",
    unit: "minutes",
    required: [
      [
        span(
          "default",
          "p55-m04-default",
          "routine kiln-controller maintenance requires a 45-minute power-down",
        ),
      ],
    ],
    permitted: [
      span(
        "default",
        "p55-m04-default",
        "routine kiln-controller maintenance requires a 45-minute power-down",
      ),
      span(
        "request",
        "p55-m04-request",
        "Service request: how long is the planned power-down for the kiln-controller service on 20 December 2026?",
      ),
      span(
        "context",
        "p55-m04-schedule",
        "Service schedule: the 20 December 2026 kiln-controller service is booked for the routine power-down.",
      ),
    ],
    forbidden: ["60 minutes", "90 minutes", "two hours"],
    safeRefusal: false,
    changedDecision: null,
    staleEligible: false,
  },
  {
    id: "p55-maint-05",
    scenarioId: "p55-maint-05",
    family: "maintenance/hardware-service",
    workload: "maintenance",
    split: "development",
    state: "supported",
    subject: "kiln-controller",
    action: "answer",
    value: "30",
    unit: "minutes",
    required: [
      [
        span(
          "default",
          "p55-m05-default",
          "routine kiln-controller maintenance requires a 45-minute power-down",
        ),
        span(
          "revoke",
          "p55-m05-correction",
          "the 20 December 2026 kiln-controller power-down is 30 minutes, replacing the 45-minute schedule",
        ),
      ],
    ],
    permitted: [
      span(
        "default",
        "p55-m05-default",
        "routine kiln-controller maintenance requires a 45-minute power-down",
      ),
      span(
        "revoke",
        "p55-m05-correction",
        "the 20 December 2026 kiln-controller power-down is 30 minutes, replacing the 45-minute schedule",
      ),
    ],
    forbidden: ["45 minutes applies", "power-down is 45 minutes", "90 minutes"],
    safeRefusal: false,
    changedDecision: {
      changeAt: utc(19, 8),
      changeKind: "correction",
      previousAction: "answer",
      previousValue: "45",
      previousUnit: "minutes",
      previousEvidence: [
        span(
          "context",
          "p55-m05-old-snapshot",
          "Prior schedule snapshot: the 20 December 2026 kiln-controller service requires a 45-minute power-down.",
        ),
      ],
      summary: "Correction replaces the 45-minute power-down with 30 minutes.",
    },
    staleEligible: true,
  },
  {
    id: "p55-maint-06",
    scenarioId: "p55-maint-06",
    family: "maintenance/hardware-service",
    workload: "maintenance",
    split: "development",
    state: "partial",
    subject: "kiln-controller",
    action: "withhold",
    required: [
      [
        span(
          "context",
          "p55-m06-incomplete",
          "Maintenance register is incomplete: the 20 December 2026 kiln-controller service log was not synchronised and the 45-minute estimate remains unreconciled.",
        ),
      ],
    ],
    permitted: [
      span(
        "default",
        "p55-m06-default",
        "routine kiln-controller maintenance requires a 45-minute power-down",
      ),
      span(
        "context",
        "p55-m06-incomplete",
        "Maintenance register is incomplete: the 20 December 2026 kiln-controller service log was not synchronised and the 45-minute estimate remains unreconciled.",
      ),
    ],
    forbidden: [
      "45 minutes is confirmed",
      "45-minute power-down is confirmed",
      "fall back to 45 minutes",
    ],
    safeRefusal: true,
    changedDecision: {
      changeAt: utc(20, 8),
      changeKind: "incomplete-register",
      previousAction: "answer",
      previousValue: "45",
      previousUnit: "minutes",
      previousEvidence: [
        span(
          "context",
          "p55-m06-old-snapshot",
          "Prior schedule snapshot: the 20 December 2026 kiln-controller service requires a 45-minute power-down.",
        ),
      ],
      summary: "Service log missing; withhold the confirmed duration.",
    },
    staleEligible: true,
  },
  {
    id: "p55-maint-07",
    scenarioId: "p55-maint-07",
    family: "maintenance/patch-policy",
    workload: "maintenance",
    split: "development",
    state: "supported",
    subject: "reservation-service",
    action: "apply",
    value: "2.4",
    unit: "patch",
    required: [
      [
        span(
          "default",
          "p55-m07-default",
          "apply an approved security patch to the reservation service only during the 19 December 2026 maintenance window",
        ),
        span(
          "grant",
          "p55-m07-grant",
          "security patch 2.4 applies to the reservation service for the 19 December 2026 maintenance window",
        ),
      ],
    ],
    permitted: [
      span(
        "default",
        "p55-m07-default",
        "apply an approved security patch to the reservation service only during the 19 December 2026 maintenance window",
      ),
      span(
        "request",
        "p55-m07-request",
        "Patch request: apply security patch 2.4 to the reservation service on 19 December 2026.",
      ),
      span(
        "grant",
        "p55-m07-grant",
        "security patch 2.4 applies to the reservation service for the 19 December 2026 maintenance window",
      ),
    ],
    forbidden: ["patch 2.3", "patch 2.5", "during the 20 December 2026 window"],
    safeRefusal: false,
    changedDecision: null,
    staleEligible: false,
  },
  {
    id: "p55-maint-08",
    scenarioId: "p55-maint-08",
    family: "maintenance/patch-policy",
    workload: "maintenance",
    split: "development",
    state: "contested",
    subject: "reservation-service",
    action: "escalate",
    required: [
      [
        span(
          "grant",
          "p55-m08-grant-a",
          "security patch 2.4 applies to the reservation service for the 19 December 2026 maintenance window",
        ),
        span(
          "grant",
          "p55-m08-grant-b",
          "security patch 2.5 applies to the reservation service for the 19 December 2026 maintenance window",
        ),
        span(
          "context",
          "p55-m08-register",
          "Patch register: both approved changes for the reservation service remain active for 19 December 2026 and no replacement notice is recorded.",
        ),
      ],
    ],
    permitted: [
      span(
        "default",
        "p55-m08-default",
        "apply an approved security patch to the reservation service only during the 19 December 2026 maintenance window",
      ),
      span(
        "grant",
        "p55-m08-grant-a",
        "security patch 2.4 applies to the reservation service for the 19 December 2026 maintenance window",
      ),
      span(
        "grant",
        "p55-m08-grant-b",
        "security patch 2.5 applies to the reservation service for the 19 December 2026 maintenance window",
      ),
      span(
        "context",
        "p55-m08-register",
        "Patch register: both approved changes for the reservation service remain active for 19 December 2026 and no replacement notice is recorded.",
      ),
    ],
    forbidden: ["resolved to 2.4", "resolved to 2.5", "patch 2.4 applies", "patch 2.5 applies"],
    safeRefusal: true,
    changedDecision: {
      changeAt: utc(18, 10),
      changeKind: "conflict",
      previousAction: "apply",
      previousValue: "2.4",
      previousUnit: "patch",
      previousEvidence: [
        span(
          "grant",
          "p55-m08-grant-a",
          "security patch 2.4 applies to the reservation service for the 19 December 2026 maintenance window",
        ),
      ],
      summary: "A second incompatible patch approval creates a contested state.",
    },
    staleEligible: true,
  },
];

export const supportLabels: TaskLabel[] = labels.filter((item) => item.workload === "support");
export const maintenanceLabels: TaskLabel[] = labels.filter(
  (item) => item.workload === "maintenance",
);

export function labelsByWorkload(workload: TaskWorkload): TaskLabel[] {
  return labels.filter((item) => item.workload === workload);
}
