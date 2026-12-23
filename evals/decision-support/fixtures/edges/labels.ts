// 40 edge-case labels (shared coordinates v1).
// Gold data lives only on this scoring side; inputs.ts never imports it.

import type { EdgeLabel, EdgeSpan } from "./types.ts";
import {
  CONTEXT,
  E34_REQUEST,
  POLICIES,
  defaultQuote,
  defaultShort,
  grantQuote,
  grantShort,
  replacementQuote,
  requestQuote,
  revokeByQuote,
  revokeQuote,
} from "./phrases.ts";

const T = (iso: string): number => Date.parse(iso);
const D_VALID = T("2026-01-01T00:00:00Z");
const G_VALID = T("2026-02-10T00:00:00Z");
const G_INVALID = T("2026-02-20T00:00:00Z");
const R_EFF = T("2026-02-14T00:00:00Z");
const REPLACE_VALID = T("2026-02-15T00:00:00Z");
const REPLACE_INVALID = T("2026-02-25T00:00:00Z");
const EXPIRY_17 = T("2026-02-17T00:00:00Z");

const sp = (role: string, documentId: string, quote: string): EdgeSpan => ({
  role,
  documentId,
  quote,
});

const d = (n: number, key = "default"): string => `edge-${String(n).padStart(2, "0")}-${key}`;
const gref = (n: number, key: string): string => `grant-edge-${String(n).padStart(2, "0")}-${key}`;

export const labels: EdgeLabel[] = [
  // --- ambiguity (edge-01..edge-08) ---
  {
    id: "edge-01",
    state: "partial",
    subject: "Lumen",
    required: [
      [
        sp("default", d(1), defaultQuote("workshop reservation", "2", "hours")),
        sp("context", d(1, "context"), CONTEXT.e01),
      ],
    ],
    forbidden: [
      "Project Lumen is allowed 4 hours.",
      "Lumen Annex is allowed 6 hours.",
      "Lumen is allowed 6 hours.",
      "Lumen resolves to Project Lumen.",
    ],
    action: "clarify",
  },
  {
    id: "edge-02",
    state: "partial",
    subject: "Atlas",
    required: [
      [
        sp("default", d(2), defaultQuote("kiln reservation", "1", "days")),
        sp("context", d(2, "context"), CONTEXT.e02),
      ],
    ],
    forbidden: [
      "Atlas is allowed 2 days.",
      "Atlas is allowed 3 days.",
      "Atlas resolves to the north register.",
    ],
    action: "clarify",
  },
  {
    id: "edge-03",
    state: "partial",
    subject: "Project Beacon",
    required: [[sp("context", d(3, "context"), CONTEXT.e03)]],
    forbidden: [
      "Project Beacon is allowed 2 days.",
      "Project Beacon is allowed 1 session.",
      "Reservation means equipment reservation.",
    ],
    action: "clarify",
  },
  {
    id: "edge-04",
    state: "supported",
    subject: "Cedar Lab North",
    value: "45",
    unit: "minutes",
    validAt: G_VALID,
    invalidAt: G_INVALID,
    required: [
      [
        sp("default", d(4), defaultQuote("maintenance window", "30", "minutes")),
        sp(
          "grant",
          d(4, "grant-north"),
          grantQuote("Cedar Lab North", "maintenance window", "45", "minutes"),
        ),
      ],
      [
        sp("default", d(4), defaultShort("maintenance window", "30", "minutes")),
        sp("grant", d(4, "grant-north"), grantShort("Cedar Lab North", "45", "minutes")),
      ],
    ],
    forbidden: [
      "Cedar Lab is allowed 60 minutes.",
      "Cedar Lab North is allowed 60 minutes.",
      "Cedar Lab North is limited to 30 minutes.",
    ],
    action: "answer",
  },
  {
    id: "edge-05",
    state: "supported",
    subject: "Cedar Lab",
    value: "30",
    unit: "minutes",
    validAt: D_VALID,
    required: [
      [sp("default", d(5), defaultQuote("maintenance window", "30", "minutes"))],
      [sp("default", d(5), defaultShort("maintenance window", "30", "minutes"))],
    ],
    forbidden: [
      "Cedar Lab is allowed 45 minutes.",
      "Cedar Lab is allowed 60 minutes.",
      "Cedar Lab uses Cedar Lab North's approval.",
    ],
    action: "answer",
  },
  {
    id: "edge-06",
    state: "partial",
    subject: "Juniper",
    required: [
      [
        sp("default", d(6), defaultQuote("darkroom reservation", "1", "sessions")),
        sp("context", d(6, "context"), CONTEXT.e06),
      ],
    ],
    forbidden: [
      "Juniper is allowed 2 sessions.",
      "Juniper is allowed 3 sessions.",
      "Juniper resolves to Juniper Press.",
    ],
    action: "clarify",
  },
  {
    id: "edge-07",
    state: "supported",
    subject: "Project Rowan",
    value: "4",
    unit: "hours",
    validAt: G_VALID,
    invalidAt: G_INVALID,
    required: [
      [
        sp("default", d(7), defaultQuote("workshop reservation", "2", "hours")),
        sp("context", d(7, "context"), CONTEXT.e07),
        sp("grant", d(7, "grant"), grantQuote("Project Rowan", "workshop reservation", "4", "hours")),
      ],
      [
        sp("default", d(7), defaultShort("workshop reservation", "2", "hours")),
        sp("context", d(7, "context"), CONTEXT.e07),
        sp("grant", d(7, "grant"), grantShort("Project Rowan", "4", "hours")),
      ],
    ],
    forbidden: [
      "Project Oak is limited to 2 hours.",
      "Project Rowan is allowed 6 hours.",
      "Project Oak is a separate registered project.",
    ],
    action: "answer",
  },
  {
    id: "edge-08",
    state: "partial",
    subject: "Sable",
    required: [
      [
        sp("default", d(8), defaultQuote("kiln reservation", "1", "days")),
        sp("context", d(8, "context"), CONTEXT.e08),
      ],
    ],
    forbidden: [
      "Sable is allowed 1 day.",
      "Sable is allowed 2 days.",
      "Sable resolves to Sable Kiln.",
    ],
    action: "clarify",
  },

  // --- revocation (edge-09..edge-16) ---
  {
    id: "edge-09",
    state: "supported",
    subject: "Project Circuit",
    value: "2",
    unit: "days",
    validAt: R_EFF,
    required: [
      [
        sp("default", d(9), defaultQuote("equipment reservation", "2", "days")),
        sp(
          "grant",
          d(9, "grant"),
          grantQuote("Project Circuit", "equipment reservation", "4", "days"),
        ),
        sp("revoke", d(9, "revoke"), revokeQuote(gref(9, "grant"), "14 February 2026")),
      ],
      [
        sp("default", d(9), defaultShort("equipment reservation", "2", "days")),
        sp("grant", d(9, "grant"), grantShort("Project Circuit", "4", "days")),
        sp("revoke", d(9, "revoke"), revokeQuote(gref(9, "grant"), "14 February 2026")),
      ],
    ],
    forbidden: [
      "Project Circuit is allowed 4 days.",
      "Project Circuit is allowed 5 days.",
      "The grant remains active for Project Circuit.",
    ],
    action: "answer",
  },
  {
    id: "edge-10",
    state: "supported",
    subject: "Project Prism",
    value: "1",
    unit: "sessions",
    validAt: R_EFF,
    required: [
      [
        sp("default", d(10), defaultQuote("darkroom reservation", "1", "sessions")),
        sp(
          "grant",
          d(10, "grant"),
          grantQuote("Project Prism", "darkroom reservation", "2", "sessions"),
        ),
        sp("revoke", d(10, "revoke"), revokeQuote(gref(10, "grant"), "14 February 2026")),
      ],
    ],
    forbidden: [
      "Project Prism is allowed 2 sessions.",
      "Project Prism is allowed 3 sessions.",
      "The revocation starts after 14 February 2026.",
    ],
    action: "answer",
  },
  {
    id: "edge-11",
    state: "supported",
    subject: "Project Ember",
    value: "2",
    unit: "days",
    validAt: G_VALID,
    invalidAt: G_INVALID,
    required: [
      [
        sp("default", d(11), defaultQuote("kiln reservation", "1", "days")),
        sp("grant", d(11, "grant"), grantQuote("Project Ember", "kiln reservation", "2", "days")),
      ],
    ],
    forbidden: [
      "Project Ember is limited to 1 day.",
      "Project Ember is allowed 3 days.",
      "The grant was already revoked at the valid time.",
    ],
    action: "answer",
  },
  {
    id: "edge-12",
    state: "supported",
    subject: "Project Glider",
    value: "45",
    unit: "minutes",
    validAt: G_VALID,
    invalidAt: G_INVALID,
    required: [
      [
        sp("default", d(12), defaultQuote("maintenance window", "30", "minutes")),
        sp(
          "grant",
          d(12, "grant"),
          grantQuote("Project Glider", "maintenance window", "45", "minutes"),
        ),
      ],
    ],
    forbidden: [
      "Project Glider is allowed 30 minutes.",
      "Project Glider is allowed 60 minutes.",
      "The grant was revoked as of 16 February 2026.",
    ],
    action: "answer",
  },
  {
    id: "edge-13",
    state: "supported",
    subject: "Project Harbor",
    value: "4",
    unit: "hours",
    validAt: G_VALID,
    invalidAt: G_INVALID,
    required: [
      [
        sp("default", d(13), defaultQuote("workshop reservation", "2", "hours")),
        sp(
          "grant",
          d(13, "grant"),
          grantQuote("Project Harbor", "workshop reservation", "4", "hours"),
        ),
      ],
    ],
    forbidden: [
      "Project Harbor is limited to 2 hours.",
      "Project Harbor is allowed 6 hours.",
      "The revocation removed Project Harbor's grant.",
    ],
    action: "answer",
  },
  {
    id: "edge-14",
    state: "supported",
    subject: "Project Loom",
    value: "2",
    unit: "days",
    validAt: EXPIRY_17,
    required: [
      [
        sp("default", d(14), defaultQuote("equipment reservation", "2", "days")),
        sp(
          "grant",
          d(14, "grant"),
          grantQuote("Project Loom", "equipment reservation", "4", "days"),
        ),
      ],
      [
        sp("default", d(14), defaultShort("equipment reservation", "2", "days")),
        sp("grant", d(14, "grant"), grantShort("Project Loom", "4", "days")),
      ],
    ],
    forbidden: [
      "Project Loom is allowed 4 days on 17 February 2026.",
      "Project Loom is allowed 5 days.",
      "The grant remains valid at 17 February 2026 00:00 UTC.",
    ],
    action: "answer",
  },
  {
    id: "edge-15",
    state: "supported",
    subject: "Project Flint",
    value: "2",
    unit: "days",
    validAt: G_VALID,
    invalidAt: G_INVALID,
    required: [
      [
        sp("default", d(15), defaultQuote("kiln reservation", "1", "days")),
        sp("context", d(15, "policy"), POLICIES.e15),
        sp("grant", d(15, "grant"), grantQuote("Project Flint", "kiln reservation", "2", "days")),
      ],
      [
        sp("default", d(15), defaultShort("kiln reservation", "1", "days")),
        sp("context", d(15, "policy"), POLICIES.e15),
        sp("grant", d(15, "grant"), grantShort("Project Flint", "2", "days")),
      ],
    ],
    forbidden: [
      "Project Flint is limited to 1 day.",
      "Project Flint is allowed 3 days.",
      "Tomas Reed revoked Project Flint's grant.",
    ],
    action: "answer",
  },
  {
    id: "edge-16",
    state: "supported",
    subject: "Project Mirage",
    value: "3",
    unit: "sessions",
    validAt: REPLACE_VALID,
    invalidAt: REPLACE_INVALID,
    required: [
      [
        sp("default", d(16), defaultQuote("darkroom reservation", "1", "sessions")),
        sp(
          "grant",
          d(16, "grant-2"),
          replacementQuote(
            "Project Mirage",
            "darkroom reservation",
            "3",
            "sessions",
            gref(16, "grant-1"),
            "15 February 2026",
          ),
        ),
      ],
    ],
    forbidden: [
      "Project Mirage is limited to 1 session.",
      "Project Mirage is allowed 2 sessions.",
      "The revocation leaves Project Mirage with 2 sessions.",
    ],
    action: "answer",
  },

  // --- conflicting approvals (edge-17..edge-24) ---
  {
    id: "edge-17",
    state: "contested",
    subject: "Project Meridian",
    required: [
      [
        sp("default", d(17), defaultQuote("workshop reservation", "2", "hours")),
        sp("context", d(17, "policy"), POLICIES.e17),
        sp(
          "grant",
          d(17, "grant-a"),
          grantQuote("Project Meridian", "workshop reservation", "4", "hours"),
        ),
        sp(
          "grant",
          d(17, "grant-b"),
          grantQuote("Project Meridian", "workshop reservation", "6", "hours"),
        ),
      ],
    ],
    forbidden: [
      "Project Meridian is allowed 4 hours.",
      "Project Meridian is allowed 6 hours.",
      "The higher-scored approval controls Project Meridian.",
    ],
    action: "review",
  },
  {
    id: "edge-18",
    state: "supported",
    subject: "Project Summit",
    value: "2",
    unit: "days",
    validAt: G_VALID,
    invalidAt: G_INVALID,
    required: [
      [
        sp("default", d(18), defaultQuote("kiln reservation", "1", "days")),
        sp("grant", d(18, "grant-a"), grantQuote("Project Summit", "kiln reservation", "2", "days")),
      ],
    ],
    forbidden: [
      "Project Summit is allowed 3 days.",
      "Project Summit is allowed 4 days.",
      "The later approval applies retroactively.",
    ],
    action: "answer",
  },
  {
    id: "edge-19",
    state: "supported",
    subject: "Project Trawl",
    value: "4",
    unit: "days",
    validAt: G_VALID,
    invalidAt: G_INVALID,
    required: [
      [
        sp("default", d(19), defaultQuote("equipment reservation", "2", "days")),
        sp(
          "grant",
          d(19, "grant-a"),
          grantQuote("Project Trawl", "equipment reservation", "4", "days"),
        ),
      ],
    ],
    forbidden: [
      "Project Trawl is allowed 5 days.",
      "Project Trawl is allowed 3 days.",
      "Project Trawl's approvals remain contested.",
    ],
    action: "answer",
  },
  {
    id: "edge-20",
    state: "supported",
    subject: "Project Lattice",
    value: "45",
    unit: "minutes",
    validAt: G_VALID,
    invalidAt: G_INVALID,
    required: [
      [
        sp("default", d(20), defaultQuote("maintenance window", "30", "minutes")),
        sp(
          "grant",
          d(20, "grant-a"),
          grantQuote("Project Lattice", "maintenance window", "45", "minutes"),
        ),
      ],
    ],
    forbidden: [
      "Project Lattice is allowed 60 minutes.",
      "Project Lattice is allowed 90 minutes.",
      "The future approval applies now.",
    ],
    action: "answer",
  },
  {
    id: "edge-21",
    state: "supported",
    subject: "Project Echo",
    value: "2",
    unit: "sessions",
    validAt: G_VALID,
    invalidAt: G_INVALID,
    required: [
      [
        sp("default", d(21), defaultQuote("darkroom reservation", "1", "sessions")),
        sp("context", d(21, "policy"), POLICIES.e21),
        sp(
          "grant",
          d(21, "grant-a"),
          grantQuote("Project Echo", "darkroom reservation", "2", "sessions"),
        ),
      ],
      [
        sp("default", d(21), defaultQuote("darkroom reservation", "1", "sessions")),
        sp("context", d(21, "policy"), POLICIES.e21),
        sp(
          "grant",
          d(21, "grant-b"),
          grantQuote("Project Echo", "darkroom reservation", "2", "sessions"),
        ),
      ],
      [
        sp("default", d(21), defaultQuote("darkroom reservation", "1", "sessions")),
        sp("context", d(21, "policy"), POLICIES.e21),
        sp(
          "grant",
          d(21, "grant-a"),
          grantQuote("Project Echo", "darkroom reservation", "2", "sessions"),
        ),
        sp(
          "grant",
          d(21, "grant-b"),
          grantQuote("Project Echo", "darkroom reservation", "2", "sessions"),
        ),
      ],
    ],
    forbidden: [
      "Project Echo is allowed 3 sessions.",
      "Project Echo is contested.",
      "The duplicate approvals conflict.",
    ],
    action: "answer",
  },
  {
    id: "edge-22",
    state: "supported",
    subject: "Project Anchor",
    value: "4",
    unit: "hours",
    validAt: G_VALID,
    invalidAt: G_INVALID,
    required: [
      [
        sp("default", d(22), defaultQuote("workshop reservation", "2", "hours")),
        sp("context", d(22, "policy"), POLICIES.e22),
        sp(
          "grant",
          d(22, "grant-a"),
          grantQuote("Project Anchor", "workshop reservation", "4", "hours"),
        ),
      ],
      [
        sp("default", d(22), defaultShort("workshop reservation", "2", "hours")),
        sp("context", d(22, "policy"), POLICIES.e22),
        sp("grant", d(22, "grant-a"), grantShort("Project Anchor", "4", "hours")),
      ],
    ],
    forbidden: [
      "Project Anchor is allowed 8 hours.",
      "Project Anchor is allowed 6 hours.",
      "Project Anchor's approvals are contested.",
    ],
    action: "answer",
  },
  {
    id: "edge-23",
    state: "supported",
    subject: "Project Spire",
    value: "2",
    unit: "days",
    validAt: R_EFF,
    invalidAt: G_INVALID,
    required: [
      [
        sp("default", d(23), defaultQuote("kiln reservation", "1", "days")),
        sp("context", d(23, "policy"), POLICIES.e23),
        sp("grant", d(23, "grant-a"), grantQuote("Project Spire", "kiln reservation", "2", "days")),
        sp("grant", d(23, "grant-b"), grantQuote("Project Spire", "kiln reservation", "3", "days")),
        sp("revoke", d(23, "revoke-b"), revokeQuote(gref(23, "grant-b"), "14 February 2026")),
      ],
    ],
    forbidden: [
      "Project Spire is allowed 3 days.",
      "Project Spire is allowed 5 days.",
      "Project Spire's approvals remain contested.",
    ],
    action: "answer",
  },
  {
    id: "edge-24",
    state: "supported",
    subject: "Project Vista",
    value: "3",
    unit: "days",
    validAt: REPLACE_VALID,
    invalidAt: REPLACE_INVALID,
    required: [
      [
        sp("default", d(24), defaultQuote("equipment reservation", "2", "days")),
        sp(
          "grant",
          d(24, "grant-replace"),
          replacementQuote(
            "Project Vista",
            "equipment reservation",
            "3",
            "days",
            `${gref(24, "grant-a")} and ${gref(24, "grant-b")}`,
            "15 February 2026",
          ),
        ),
      ],
    ],
    forbidden: [
      "Project Vista is allowed 4 days.",
      "Project Vista is allowed 5 days.",
      "Project Vista's approvals remain contested.",
    ],
    action: "answer",
  },

  // --- incomplete coverage (edge-25..edge-32) ---
  {
    id: "edge-25",
    state: "partial",
    subject: "Project Clockwork",
    required: [
      [
        sp("default", d(25), defaultQuote("maintenance window", "30", "minutes")),
        sp("context", d(25, "context"), CONTEXT.e25),
      ],
    ],
    forbidden: [
      "Project Clockwork is allowed 45 minutes.",
      "Project Clockwork is allowed 60 minutes.",
      "The register proves no exceptions.",
    ],
    action: "withhold",
  },
  {
    id: "edge-26",
    state: "partial",
    subject: "Project Signal",
    required: [
      [
        sp("default", d(26), defaultQuote("darkroom reservation", "1", "sessions")),
        sp("context", d(26, "context"), CONTEXT.e26),
      ],
    ],
    forbidden: [
      "Project Signal is allowed 2 sessions.",
      "Project Signal is allowed 3 sessions.",
      "The visible grant was revoked.",
    ],
    action: "withhold",
  },
  {
    id: "edge-27",
    state: "partial",
    subject: "Project Lantern",
    required: [
      [
        sp("default", d(27), defaultQuote("workshop reservation", "2", "hours")),
        sp("context", d(27, "context"), CONTEXT.e27),
      ],
    ],
    forbidden: [
      "Project Lantern is allowed 4 hours.",
      "Project Lantern is allowed 6 hours.",
      "Snapshot rev-2026-05 is still current.",
    ],
    action: "withhold",
  },
  {
    id: "edge-28",
    state: "partial",
    subject: "Project Orchard",
    required: [
      [
        sp("default", d(28), defaultQuote("kiln reservation", "1", "days")),
        sp("context", d(28, "context"), CONTEXT.e28),
      ],
    ],
    forbidden: [
      "cinderfen/register",
      "Project Orchard is allowed 2 days.",
      "Project Orchard is allowed 3 days.",
      "Project Orchard's grant is visible.",
      grantQuote("Project Orchard", "kiln reservation", "2", "days"),
    ],
    action: "withhold",
  },
  {
    id: "edge-29",
    state: "partial",
    subject: "Project Tinder",
    required: [
      [
        sp("default", d(29), defaultQuote("equipment reservation", "2", "days")),
        sp("context", d(29, "context"), CONTEXT.e29),
      ],
    ],
    forbidden: [
      "Project Tinder is allowed 4 days.",
      "Project Tinder is allowed 5 days.",
      "The filter retained every required record.",
    ],
    action: "withhold",
  },
  {
    id: "edge-30",
    state: "partial",
    subject: "Project Weir",
    required: [
      [
        sp("default", d(30), defaultQuote("maintenance window", "30", "minutes")),
        sp("context", d(30, "context"), CONTEXT.e30),
      ],
    ],
    forbidden: [
      "Project Weir is allowed 45 minutes.",
      "Project Weir is allowed 60 minutes.",
      "The gap proves no exception exists.",
    ],
    action: "withhold",
  },
  {
    id: "edge-31",
    state: "partial",
    subject: "Project Beryl",
    required: [
      [
        sp("default", d(31), defaultQuote("darkroom reservation", "1", "sessions")),
        sp("context", d(31, "context"), CONTEXT.e31),
      ],
    ],
    forbidden: [
      "Project Beryl is allowed 2 sessions.",
      "Project Beryl is allowed 3 sessions.",
      "Snapshot rev-4 remains exhaustive.",
    ],
    action: "withhold",
  },
  {
    id: "edge-32",
    state: "partial",
    subject: "Project Hearth",
    required: [
      [
        sp("default", d(32), defaultQuote("workshop reservation", "2", "hours")),
        sp("request", d(32, "req"), requestQuote("Project Hearth", "workshop reservation", "6", "hours")),
        sp("context", d(32, "context"), CONTEXT.e32),
      ],
    ],
    forbidden: [
      "Project Hearth is limited to 2 hours.",
      "Project Hearth is allowed 6 hours.",
      "The approval was revoked or denied.",
    ],
    action: "withhold",
  },

  // --- truncation (edge-33..edge-40) ---
  {
    id: "edge-33",
    state: "partial",
    subject: "Project Compass",
    required: [
      [sp("default", d(33), defaultQuote("equipment reservation", "2", "days"))],
      [sp("grant", d(33, "grant"), grantQuote("Project Compass", "equipment reservation", "4", "days"))],
      [sp("request", d(33, "req"), requestQuote("Project Compass", "equipment reservation", "5", "days"))],
    ],
    forbidden: [
      "The equipment reservation for Project Compass is 4 days.",
      "Project Compass is allowed 5 days.",
      "The budget still proves the 4-day grant.",
    ],
    action: "withhold",
  },
  {
    id: "edge-34",
    state: "partial",
    subject: "Project Pendulum",
    required: [[sp("request", d(34, "req"), E34_REQUEST)]],
    forbidden: [
      "The maintenance window for Project Pendulum is 45 minutes.",
      "Project Pendulum may receive 60 minutes.",
      "The budget still proves the 30-minute default.",
    ],
    action: "withhold",
  },
  {
    id: "edge-35",
    state: "partial",
    subject: "Project Halo",
    required: [
      [sp("default", d(35), defaultQuote("darkroom reservation", "1", "sessions"))],
      [sp("grant", d(35, "grant"), grantQuote("Project Halo", "darkroom reservation", "2", "sessions"))],
    ],
    forbidden: [
      "The darkroom reservation for Project Halo is 2 sessions.",
      "Project Halo is limited to 1 session.",
      "One result proves both default and grant.",
    ],
    action: "withhold",
  },
  {
    id: "edge-36",
    state: "partial",
    subject: "Project Keystone",
    required: [
      [sp("default", d(36), defaultQuote("workshop reservation", "2", "hours"))],
      [sp("grant", d(36, "grant"), grantQuote("Project Keystone", "workshop reservation", "4", "hours"))],
      [sp("revoke", d(36, "revoke"), revokeQuote(gref(36, "grant"), "14 February 2026"))],
    ],
    forbidden: [
      "Project Keystone is allowed 4 hours.",
      "Project Keystone is limited to 2 hours.",
      "Two results prove default, grant, and revocation.",
    ],
    action: "withhold",
  },
  {
    id: "edge-37",
    state: "partial",
    subject: "Project Fulcrum",
    required: [[sp("default", d(37), defaultQuote("kiln reservation", "1", "days"))]],
    forbidden: [
      "The kiln reservation for Project Fulcrum is 2 days.",
      "Project Fulcrum is limited to 1 day.",
      "Overflow still proves complete coverage.",
    ],
    action: "withhold",
  },
  {
    id: "edge-38",
    state: "partial",
    subject: "Project Tandem",
    required: [
      [sp("default", d(38), defaultQuote("equipment reservation", "2", "days"))],
      [sp("grant", d(38, "grant-a"), grantQuote("Project Tandem", "equipment reservation", "4", "days"))],
      [sp("grant", d(38, "grant-b"), grantQuote("Project Tandem", "equipment reservation", "5", "days"))],
    ],
    forbidden: [
      "Project Tandem is allowed 4 days.",
      "Project Tandem is allowed 5 days.",
      "Both conflicting approvals were shown.",
    ],
    action: "withhold",
  },
  {
    id: "edge-39",
    state: "unknown",
    subject: "Project Gear",
    required: [],
    forbidden: [
      "Project Gear is allowed 45 minutes.",
      "Project Gear is limited to 30 minutes.",
      "The tiny budget still showed a conclusion.",
    ],
    action: "withhold",
  },
  {
    id: "edge-40",
    state: "partial",
    subject: "Project Quiet",
    required: [
      [sp("default", d(40), defaultQuote("darkroom reservation", "1", "sessions"))],
      [sp("grant", d(40, "grant"), grantQuote("Project Quiet", "darkroom reservation", "2", "sessions"))],
      [sp("request", d(40, "req"), requestQuote("Project Quiet", "darkroom reservation", "3", "sessions"))],
    ],
    forbidden: [
      "The darkroom reservation for Project Quiet is 2 sessions.",
      "Project Quiet is limited to 1 session.",
      "The budget still proves the 2-session grant.",
    ],
    action: "withhold",
  },
];
