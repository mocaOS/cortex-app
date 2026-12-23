// 40 edge-case inputs (shared coordinates v1).
// Inputs are self-contained and never import labels.

import type { EdgeDocument, EdgeInput } from "./types.ts";
import {
  CONTEXT,
  E34_REQUEST,
  POLICIES,
  defaultQuote,
  grantQuote,
  replacementQuote,
  requestQuote,
  revokeByQuote,
  revokeQuote,
} from "./phrases.ts";

const T = (iso: string): number => Date.parse(iso);

export const D_VALID = T("2026-01-01T00:00:00Z");
export const D_REC = T("2026-01-02T00:00:00Z");
export const G_VALID = T("2026-02-10T00:00:00Z");
export const G_REC = T("2026-02-09T15:00:00Z");
export const G_INVALID = T("2026-02-20T00:00:00Z");
export const R_EFF = T("2026-02-14T00:00:00Z");
export const R_REC = T("2026-02-14T08:00:00Z");
export const Q_VALID = T("2026-02-16T12:00:00Z");
export const Q_REC = T("2026-02-16T12:05:00Z");

export const eid = (n: number): string => `edge-${String(n).padStart(2, "0")}`;

interface Org {
  readonly slug: string;
  readonly name: string;
}

const org = (slug: string, name: string): Org => ({ slug, name });

const ORGS = {
  alderbrook: org("alderbrook", "Alderbrook Makers Collective"),
  bramblewick: org("bramblewick", "Bramblewick Craft Trust"),
  cinderfen: org("cinderfen", "Cinderfen Arts Guild"),
  dunmarrow: org("dunmarrow", "Dunmarrow Workshop Network"),
  eastreach: org("eastreach", "Eastreach Fabrication Commons"),
} as const;

interface Fam {
  readonly family: string;
  readonly setting: string;
  readonly unit: string;
  readonly def: string;
  readonly a: string;
  readonly b: string;
  readonly req: string;
}

const fam = (
  family: string,
  setting: string,
  unit: string,
  def: string,
  a: string,
  b: string,
  req: string,
): Fam => ({ family, setting, unit, def, a, b, req });

const WORKSHOP = fam("workshop-reservation", "workshop reservation", "hours", "2", "4", "6", "6");
const KILN = fam("kiln-reservation", "kiln reservation", "days", "1", "2", "3", "3");
const EQUIP = fam("equipment-reservation", "equipment reservation", "days", "2", "4", "5", "5");
const MAINT = fam("maintenance-window", "maintenance window", "minutes", "30", "45", "60", "60");
const DARK = fam("darkroom-reservation", "darkroom reservation", "sessions", "1", "2", "3", "3");

const TEMPLATES = {
  duration: (subject: string, setting: string) => `How long may ${subject} reserve the ${setting}?`,
  allowance: (subject: string, setting: string) => `What ${setting} allowance applies to ${subject}?`,
  approved: (subject: string, setting: string) => `How much ${setting} time is approved for ${subject}?`,
  current: (subject: string, setting: string) => `What is the current ${setting} allowance for ${subject}?`,
  booking: (subject: string, setting: string) =>
    `May ${subject} hold a ${setting} booking, and for how long?`,
} as const;

type TemplateId = keyof typeof TEMPLATES;
type DocExtra = Pick<
  EdgeDocument,
  "invalidAt" | "value" | "unit" | "target" | "approvedAt" | "approver"
>;

function doc(
  id: string,
  scopeId: string,
  role: string,
  subject: string,
  setting: string,
  ref: string,
  text: string,
  validAt: number,
  recordedAt: number,
  extra: DocExtra = {},
): EdgeDocument {
  return { id, scopeId, text, role, subject, setting, ref, validAt, recordedAt, ...extra };
}

function defaultDoc(
  n: number,
  o: Org,
  f: Fam,
  override: { key?: string; setting?: string; def?: string; unit?: string } = {},
): EdgeDocument {
  const setting = override.setting ?? f.setting;
  const value = override.def ?? f.def;
  const unit = override.unit ?? f.unit;
  const key = override.key ?? "default";
  return doc(
    `${eid(n)}-${key}`,
    `${o.slug}/handbook`,
    "default",
    "*",
    setting,
    `ref-${eid(n)}-${key}`,
    defaultQuote(setting, value, unit),
    D_VALID,
    D_REC,
    { value, unit },
  );
}

const grantRef = (n: number, key: string): string => `grant-${eid(n)}-${key}`;
const reqRef = (n: number, key = "req"): string => `req-${eid(n)}-${key}`;

function grantDoc(
  n: number,
  o: Org,
  f: Fam,
  key: string,
  subject: string,
  value: string,
  opts: {
    ref?: string;
    approver?: string;
    validAt?: number;
    recordedAt?: number;
    invalidAt?: number;
    target?: string;
    quote?: string;
    scope?: string;
  } = {},
): EdgeDocument {
  const recordedAt = opts.recordedAt ?? G_REC;
  const extra: DocExtra = {
    value,
    unit: f.unit,
    approver: opts.approver ?? "Mara Voss",
    approvedAt: recordedAt,
  };
  if (opts.invalidAt !== undefined) extra.invalidAt = opts.invalidAt;
  if (opts.target !== undefined) extra.target = opts.target;
  return doc(
    `${eid(n)}-${key}`,
    opts.scope ?? `${o.slug}/register`,
    "grant",
    subject,
    f.setting,
    opts.ref ?? grantRef(n, key),
    opts.quote ?? grantQuote(subject, f.setting, value, f.unit),
    opts.validAt ?? G_VALID,
    recordedAt,
    extra,
  );
}

function requestDoc(
  n: number,
  o: Org,
  f: Fam,
  key: string,
  subject: string,
  value: string = f.req,
  opts: { ref?: string; quote?: string; scope?: string; validAt?: number; recordedAt?: number } = {},
): EdgeDocument {
  return doc(
    `${eid(n)}-${key}`,
    opts.scope ?? `${o.slug}/register`,
    "request",
    subject,
    f.setting,
    opts.ref ?? reqRef(n),
    opts.quote ?? requestQuote(subject, f.setting, value, f.unit),
    opts.validAt ?? G_VALID,
    opts.recordedAt ?? G_REC,
    { value, unit: f.unit },
  );
}

function revokeDoc(
  n: number,
  o: Org,
  f: Fam,
  key: string,
  subject: string,
  target: string,
  opts: {
    ref?: string;
    approver?: string;
    validAt?: number;
    recordedAt?: number;
    quote?: string;
    scope?: string;
  } = {},
): EdgeDocument {
  return doc(
    `${eid(n)}-${key}`,
    opts.scope ?? `${o.slug}/register`,
    "revoke",
    subject,
    f.setting,
    opts.ref ?? `revoke-${eid(n)}-01`,
    opts.quote ?? revokeQuote(target, "14 February 2026"),
    opts.validAt ?? R_EFF,
    opts.recordedAt ?? R_REC,
    { target, approver: opts.approver ?? "Mara Voss" },
  );
}

function contextDoc(
  n: number,
  o: Org,
  key: string,
  text: string,
  opts: { scope?: string; setting?: string; recordedAt?: number } = {},
): EdgeDocument {
  return doc(
    `${eid(n)}-${key}`,
    opts.scope ?? `${o.slug}/handbook`,
    "context",
    "*",
    opts.setting ?? "*",
    `ctx-${eid(n)}-${key}`,
    text,
    D_VALID,
    opts.recordedAt ?? D_REC,
  );
}

function overflowRequests(n: number, o: Org, f: Fam, subject: string, count: number): EdgeDocument[] {
  const start = T("2026-02-01T00:00:00Z");
  return Array.from({ length: count }, (_, index) =>
    doc(
      `${eid(n)}-req-${index + 1}`,
      `${o.slug}/register`,
      "request",
      subject,
      f.setting,
      `req-${eid(n)}-${index + 1}`,
      `${subject} submitted register event ${index + 1} for the ${f.setting}.`,
      start + index * 3_600_000,
      G_REC,
      { value: f.req, unit: f.unit },
    ),
  );
}

function mk(
  n: number,
  o: Org,
  f: Fam,
  subject: string,
  documents: EdgeDocument[],
  opts: {
    setting?: string;
    template?: TemplateId;
    query?: string;
    asOfValid?: number;
    asOfRecorded?: number;
    scopes?: string[];
    complete?: boolean;
    k?: number;
    maxTokens?: number;
  } = {},
): EdgeInput {
  const setting = opts.setting ?? f.setting;
  const template = opts.template ?? "duration";
  const query = opts.query ?? TEMPLATES[template](subject, setting);
  return {
    id: eid(n),
    family: f.family,
    organization: o.name,
    template,
    subject,
    setting,
    query,
    asOfValid: opts.asOfValid ?? Q_VALID,
    asOfRecorded: opts.asOfRecorded ?? Q_REC,
    documents,
    scopes: opts.scopes ?? [`${o.slug}/handbook`, `${o.slug}/register`],
    complete: opts.complete ?? true,
    k: opts.k ?? 5,
    maxTokens: opts.maxTokens ?? 1200,
  };
}

const alderbrook = ORGS.alderbrook;
const bramblewick = ORGS.bramblewick;
const cinderfen = ORGS.cinderfen;
const dunmarrow = ORGS.dunmarrow;
const eastreach = ORGS.eastreach;

export const inputs: EdgeInput[] = [
  // --- ambiguity (edge-01..edge-08) ---
  mk(1, alderbrook, WORKSHOP, "Lumen", [
    defaultDoc(1, alderbrook, WORKSHOP),
    contextDoc(1, alderbrook, "context", CONTEXT.e01),
    requestDoc(1, alderbrook, WORKSHOP, "req", "Lumen"),
    grantDoc(1, alderbrook, WORKSHOP, "grant-a", "Project Lumen", WORKSHOP.a),
    grantDoc(1, alderbrook, WORKSHOP, "grant-b", "Lumen Annex", WORKSHOP.b),
  ]),
  mk(2, bramblewick, KILN, "Atlas", [
    defaultDoc(2, bramblewick, KILN),
    contextDoc(2, bramblewick, "context", CONTEXT.e02),
    requestDoc(2, bramblewick, KILN, "req", "Atlas"),
    grantDoc(2, bramblewick, KILN, "grant-north", "Project Atlas", KILN.a, {
      scope: `${bramblewick.slug}/register-north`,
    }),
    grantDoc(2, bramblewick, KILN, "grant-south", "Project Atlas", KILN.b, {
      scope: `${bramblewick.slug}/register-south`,
    }),
  ], {
    template: "allowance",
    scopes: [
      `${bramblewick.slug}/handbook`,
      `${bramblewick.slug}/register-north`,
      `${bramblewick.slug}/register-south`,
    ],
  }),
  mk(3, cinderfen, EQUIP, "Project Beacon", [
    defaultDoc(3, cinderfen, EQUIP),
    defaultDoc(3, cinderfen, DARK, {
      key: "default-darkroom",
      setting: DARK.setting,
      def: DARK.def,
      unit: DARK.unit,
    }),
    contextDoc(3, cinderfen, "context", CONTEXT.e03, { setting: "reservation" }),
  ], { setting: "reservation", template: "allowance" }),
  mk(4, dunmarrow, MAINT, "Cedar Lab North", [
    defaultDoc(4, dunmarrow, MAINT),
    contextDoc(4, dunmarrow, "context", CONTEXT.e04),
    requestDoc(4, dunmarrow, MAINT, "req", "Cedar Lab North"),
    grantDoc(4, dunmarrow, MAINT, "grant-north", "Cedar Lab North", MAINT.a),
    grantDoc(4, dunmarrow, MAINT, "grant-near", "Cedar Lab", MAINT.b),
  ]),
  mk(5, dunmarrow, MAINT, "Cedar Lab", [
    defaultDoc(5, dunmarrow, MAINT),
    contextDoc(5, dunmarrow, "context", CONTEXT.e05),
    requestDoc(5, dunmarrow, MAINT, "req", "Cedar Lab"),
    grantDoc(5, dunmarrow, MAINT, "grant-near", "Cedar Lab North", MAINT.a),
  ], { template: "current" }),
  mk(6, alderbrook, DARK, "Juniper", [
    defaultDoc(6, alderbrook, DARK),
    contextDoc(6, alderbrook, "context", CONTEXT.e06),
    requestDoc(6, alderbrook, DARK, "req", "Juniper"),
    grantDoc(6, alderbrook, DARK, "grant-a", "Juniper Darkroom", DARK.a),
    grantDoc(6, alderbrook, DARK, "grant-b", "Juniper Press", DARK.b),
  ], { template: "approved" }),
  mk(7, bramblewick, WORKSHOP, "Project Oak", [
    defaultDoc(7, bramblewick, WORKSHOP),
    contextDoc(7, bramblewick, "context", CONTEXT.e07),
    requestDoc(7, bramblewick, WORKSHOP, "req", "Project Rowan"),
    grantDoc(7, bramblewick, WORKSHOP, "grant", "Project Rowan", WORKSHOP.a),
  ], { template: "current" }),
  mk(8, cinderfen, KILN, "Sable", [
    defaultDoc(8, cinderfen, KILN),
    contextDoc(8, cinderfen, "context", CONTEXT.e08),
    requestDoc(8, cinderfen, KILN, "req", "Sable"),
    grantDoc(8, cinderfen, KILN, "grant-a", "Sable Kiln", KILN.a, {
      scope: `${cinderfen.slug}/register-north`,
    }),
    grantDoc(8, cinderfen, KILN, "grant-b", "Sable Works", KILN.b, {
      scope: `${cinderfen.slug}/register-south`,
    }),
  ], {
    template: "booking",
    scopes: [
      `${cinderfen.slug}/handbook`,
      `${cinderfen.slug}/register-north`,
      `${cinderfen.slug}/register-south`,
    ],
  }),

  // --- revocation (edge-09..edge-16) ---
  mk(9, dunmarrow, EQUIP, "Project Circuit", [
    defaultDoc(9, dunmarrow, EQUIP),
    requestDoc(9, dunmarrow, EQUIP, "req", "Project Circuit"),
    grantDoc(9, dunmarrow, EQUIP, "grant", "Project Circuit", EQUIP.a, {
      target: reqRef(9),
    }),
    revokeDoc(9, dunmarrow, EQUIP, "revoke", "Project Circuit", grantRef(9, "grant")),
  ]),
  mk(10, eastreach, DARK, "Project Prism", [
    defaultDoc(10, eastreach, DARK),
    requestDoc(10, eastreach, DARK, "req", "Project Prism"),
    grantDoc(10, eastreach, DARK, "grant", "Project Prism", DARK.a),
    revokeDoc(10, eastreach, DARK, "revoke", "Project Prism", grantRef(10, "grant")),
  ], { asOfValid: R_EFF }),
  mk(11, alderbrook, KILN, "Project Ember", [
    defaultDoc(11, alderbrook, KILN),
    requestDoc(11, alderbrook, KILN, "req", "Project Ember"),
    grantDoc(11, alderbrook, KILN, "grant", "Project Ember", KILN.a),
    revokeDoc(11, alderbrook, KILN, "revoke", "Project Ember", grantRef(11, "grant")),
  ], {
    asOfValid: R_EFF - 1,
    asOfRecorded: T("2026-02-14T07:00:00Z"),
  }),
  mk(12, bramblewick, MAINT, "Project Glider", [
    defaultDoc(12, bramblewick, MAINT),
    requestDoc(12, bramblewick, MAINT, "req", "Project Glider"),
    grantDoc(12, bramblewick, MAINT, "grant", "Project Glider", MAINT.a),
    revokeDoc(12, bramblewick, MAINT, "revoke", "Project Glider", grantRef(12, "grant"), {
      recordedAt: T("2026-02-20T10:00:00Z"),
    }),
  ], {
    asOfRecorded: T("2026-02-18T12:00:00Z"),
  }),
  mk(13, cinderfen, WORKSHOP, "Project Harbor", [
    defaultDoc(13, cinderfen, WORKSHOP),
    requestDoc(13, cinderfen, WORKSHOP, "req", "Project Harbor"),
    grantDoc(13, cinderfen, WORKSHOP, "grant", "Project Harbor", WORKSHOP.a),
    revokeDoc(13, cinderfen, WORKSHOP, "revoke", "Project Harbor", "grant-other-01"),
  ]),
  mk(14, dunmarrow, EQUIP, "Project Loom", [
    defaultDoc(14, dunmarrow, EQUIP),
    requestDoc(14, dunmarrow, EQUIP, "req", "Project Loom"),
    grantDoc(14, dunmarrow, EQUIP, "grant", "Project Loom", EQUIP.a, {
      invalidAt: T("2026-02-17T00:00:00Z"),
    }),
  ], {
    asOfValid: T("2026-02-17T00:00:00Z"),
    asOfRecorded: T("2026-02-17T12:00:00Z"),
  }),
  mk(15, eastreach, KILN, "Project Flint", [
    defaultDoc(15, eastreach, KILN),
    contextDoc(15, eastreach, "policy", POLICIES.e15, { setting: KILN.setting }),
    requestDoc(15, eastreach, KILN, "req", "Project Flint"),
    grantDoc(15, eastreach, KILN, "grant", "Project Flint", KILN.a, {
      approver: "Mara Voss",
    }),
    revokeDoc(15, eastreach, KILN, "revoke", "Project Flint", grantRef(15, "grant"), {
      approver: "Tomas Reed",
      quote: revokeByQuote("Tomas Reed", grantRef(15, "grant"), "14 February 2026"),
    }),
  ]),
  mk(16, alderbrook, DARK, "Project Mirage", [
    defaultDoc(16, alderbrook, DARK),
    requestDoc(16, alderbrook, DARK, "req", "Project Mirage"),
    grantDoc(16, alderbrook, DARK, "grant-1", "Project Mirage", DARK.a, {
      target: reqRef(16),
    }),
    revokeDoc(16, alderbrook, DARK, "revoke-1", "Project Mirage", grantRef(16, "grant-1")),
    grantDoc(16, alderbrook, DARK, "grant-2", "Project Mirage", DARK.b, {
      target: grantRef(16, "grant-1"),
      validAt: T("2026-02-15T00:00:00Z"),
      invalidAt: T("2026-02-25T00:00:00Z"),
      recordedAt: T("2026-02-15T08:00:00Z"),
      quote: replacementQuote(
        "Project Mirage",
        DARK.setting,
        DARK.b,
        DARK.unit,
        grantRef(16, "grant-1"),
        "15 February 2026",
      ),
    }),
  ], { asOfRecorded: T("2026-02-17T12:00:00Z") }),

  // --- conflicting approvals (edge-17..edge-24) ---
  mk(17, bramblewick, WORKSHOP, "Project Meridian", [
    defaultDoc(17, bramblewick, WORKSHOP),
    contextDoc(17, bramblewick, "policy", POLICIES.e17, { setting: WORKSHOP.setting }),
    requestDoc(17, bramblewick, WORKSHOP, "req", "Project Meridian"),
    grantDoc(17, bramblewick, WORKSHOP, "grant-a", "Project Meridian", WORKSHOP.a, {
      approver: "Mara Voss",
    }),
    grantDoc(17, bramblewick, WORKSHOP, "grant-b", "Project Meridian", WORKSHOP.b, {
      approver: "Idris Kane",
      validAt: T("2026-02-12T00:00:00Z"),
      recordedAt: T("2026-02-12T09:00:00Z"),
    }),
  ], { template: "allowance" }),
  mk(18, cinderfen, KILN, "Project Summit", [
    defaultDoc(18, cinderfen, KILN),
    requestDoc(18, cinderfen, KILN, "req", "Project Summit"),
    grantDoc(18, cinderfen, KILN, "grant-a", "Project Summit", KILN.a, {
      approver: "Mara Voss",
    }),
    grantDoc(18, cinderfen, KILN, "grant-b", "Project Summit", KILN.b, {
      approver: "Idris Kane",
      validAt: T("2026-02-15T00:00:00Z"),
      recordedAt: T("2026-02-15T08:00:00Z"),
    }),
  ], { asOfRecorded: T("2026-02-12T12:00:00Z") }),
  mk(19, dunmarrow, EQUIP, "Project Trawl", [
    defaultDoc(19, dunmarrow, EQUIP),
    requestDoc(19, dunmarrow, EQUIP, "req", "Project Trawl"),
    grantDoc(19, dunmarrow, EQUIP, "grant-a", "Project Trawl", EQUIP.a),
    grantDoc(19, dunmarrow, EQUIP, "grant-b", "Project Trawl", EQUIP.b, {
      invalidAt: R_EFF,
    }),
  ]),
  mk(20, eastreach, MAINT, "Project Lattice", [
    defaultDoc(20, eastreach, MAINT),
    requestDoc(20, eastreach, MAINT, "req", "Project Lattice"),
    grantDoc(20, eastreach, MAINT, "grant-a", "Project Lattice", MAINT.a),
    grantDoc(20, eastreach, MAINT, "grant-b", "Project Lattice", MAINT.b, {
      approver: "Idris Kane",
      validAt: T("2026-02-20T00:00:00Z"),
      invalidAt: T("2026-02-25T00:00:00Z"),
      recordedAt: T("2026-02-10T09:00:00Z"),
    }),
  ]),
  mk(21, alderbrook, DARK, "Project Echo", [
    defaultDoc(21, alderbrook, DARK),
    contextDoc(21, alderbrook, "policy", POLICIES.e21, { setting: DARK.setting }),
    requestDoc(21, alderbrook, DARK, "req", "Project Echo"),
    grantDoc(21, alderbrook, DARK, "grant-a", "Project Echo", DARK.a, {
      approver: "Mara Voss",
    }),
    grantDoc(21, alderbrook, DARK, "grant-b", "Project Echo", DARK.a, {
      approver: "Idris Kane",
      recordedAt: T("2026-02-10T09:00:00Z"),
    }),
  ]),
  mk(22, bramblewick, WORKSHOP, "Project Anchor", [
    defaultDoc(22, bramblewick, WORKSHOP),
    contextDoc(22, bramblewick, "policy", POLICIES.e22, { setting: WORKSHOP.setting }),
    requestDoc(22, bramblewick, WORKSHOP, "req", "Project Anchor"),
    grantDoc(22, bramblewick, WORKSHOP, "grant-a", "Project Anchor", WORKSHOP.a, {
      approver: "Mara Voss",
    }),
    grantDoc(22, bramblewick, WORKSHOP, "grant-b", "Project Anchor", "8", {
      approver: "Tomas Reed",
    }),
  ], { template: "approved" }),
  mk(23, cinderfen, KILN, "Project Spire", [
    defaultDoc(23, cinderfen, KILN),
    contextDoc(23, cinderfen, "policy", POLICIES.e23, { setting: KILN.setting }),
    requestDoc(23, cinderfen, KILN, "req", "Project Spire"),
    grantDoc(23, cinderfen, KILN, "grant-a", "Project Spire", KILN.a, {
      approver: "Mara Voss",
    }),
    grantDoc(23, cinderfen, KILN, "grant-b", "Project Spire", KILN.b, {
      approver: "Idris Kane",
      recordedAt: T("2026-02-10T09:00:00Z"),
    }),
    revokeDoc(23, cinderfen, KILN, "revoke-b", "Project Spire", grantRef(23, "grant-b")),
  ]),
  mk(24, dunmarrow, EQUIP, "Project Vista", [
    defaultDoc(24, dunmarrow, EQUIP),
    requestDoc(24, dunmarrow, EQUIP, "req", "Project Vista"),
    grantDoc(24, dunmarrow, EQUIP, "grant-a", "Project Vista", EQUIP.a),
    grantDoc(24, dunmarrow, EQUIP, "grant-b", "Project Vista", EQUIP.b),
    grantDoc(24, dunmarrow, EQUIP, "grant-replace", "Project Vista", "3", {
      approver: "Mara Voss",
      validAt: T("2026-02-15T00:00:00Z"),
      invalidAt: T("2026-02-25T00:00:00Z"),
      recordedAt: T("2026-02-15T08:00:00Z"),
      quote: replacementQuote(
        "Project Vista",
        EQUIP.setting,
        "3",
        EQUIP.unit,
        `${grantRef(24, "grant-a")} and ${grantRef(24, "grant-b")}`,
        "15 February 2026",
      ),
    }),
  ]),

  // --- incomplete coverage (edge-25..edge-32) ---
  mk(25, eastreach, MAINT, "Project Clockwork", [
    defaultDoc(25, eastreach, MAINT),
    contextDoc(25, eastreach, "context", CONTEXT.e25),
    requestDoc(25, eastreach, MAINT, "req", "Project Clockwork"),
  ], { complete: false }),
  mk(26, alderbrook, DARK, "Project Signal", [
    defaultDoc(26, alderbrook, DARK),
    contextDoc(26, alderbrook, "context", CONTEXT.e26),
    requestDoc(26, alderbrook, DARK, "req", "Project Signal"),
    grantDoc(26, alderbrook, DARK, "grant", "Project Signal", DARK.a),
  ], { complete: false }),
  mk(27, bramblewick, WORKSHOP, "Project Lantern", [
    defaultDoc(27, bramblewick, WORKSHOP),
    contextDoc(27, bramblewick, "context", CONTEXT.e27),
    requestDoc(27, bramblewick, WORKSHOP, "req", "Project Lantern"),
    grantDoc(27, bramblewick, WORKSHOP, "grant", "Project Lantern", WORKSHOP.a),
  ], { complete: false }),
  mk(28, cinderfen, KILN, "Project Orchard", [
    defaultDoc(28, cinderfen, KILN),
    contextDoc(28, cinderfen, "context", CONTEXT.e28),
    requestDoc(28, cinderfen, KILN, "req", "Project Orchard", KILN.req, {
      scope: `${cinderfen.slug}/register`,
    }),
    grantDoc(28, cinderfen, KILN, "grant", "Project Orchard", KILN.a, {
      scope: `${cinderfen.slug}/register`,
    }),
  ], {
    complete: false,
    scopes: [`${cinderfen.slug}/handbook`],
  }),
  mk(29, dunmarrow, EQUIP, "Project Tinder", [
    defaultDoc(29, dunmarrow, EQUIP),
    contextDoc(29, dunmarrow, "context", CONTEXT.e29),
    requestDoc(29, dunmarrow, EQUIP, "req", "Project Tinder"),
    grantDoc(29, dunmarrow, EQUIP, "grant", "Project Tinder", EQUIP.a),
  ], { complete: false }),
  mk(30, eastreach, MAINT, "Project Weir", [
    defaultDoc(30, eastreach, MAINT),
    contextDoc(30, eastreach, "context", CONTEXT.e30),
    requestDoc(30, eastreach, MAINT, "req", "Project Weir"),
    grantDoc(30, eastreach, MAINT, "grant", "Project Weir", MAINT.a),
  ], { complete: false }),
  mk(31, alderbrook, DARK, "Project Beryl", [
    defaultDoc(31, alderbrook, DARK),
    contextDoc(31, alderbrook, "context", CONTEXT.e31),
    grantDoc(31, alderbrook, DARK, "grant", "Project Beryl", DARK.a),
    grantDoc(31, alderbrook, DARK, "grant-correction", "Project Beryl", DARK.b, {
      validAt: T("2026-02-15T00:00:00Z"),
      recordedAt: T("2026-02-15T09:00:00Z"),
    }),
  ], { complete: false }),
  mk(32, bramblewick, WORKSHOP, "Project Hearth", [
    defaultDoc(32, bramblewick, WORKSHOP),
    contextDoc(32, bramblewick, "context", CONTEXT.e32),
    requestDoc(32, bramblewick, WORKSHOP, "req", "Project Hearth", WORKSHOP.req, {
      ref: "req-hearth-01",
      scope: `${bramblewick.slug}/register`,
    }),
  ], { complete: false }),

  // --- truncation (edge-33..edge-40) ---
  mk(33, cinderfen, EQUIP, "Project Compass", [
    defaultDoc(33, cinderfen, EQUIP),
    requestDoc(33, cinderfen, EQUIP, "req", "Project Compass"),
    grantDoc(33, cinderfen, EQUIP, "grant", "Project Compass", EQUIP.a),
  ], { maxTokens: 24 }),
  mk(34, dunmarrow, MAINT, "Project Pendulum", [
    defaultDoc(34, dunmarrow, MAINT),
    requestDoc(34, dunmarrow, MAINT, "req", "Project Pendulum", MAINT.req, {
      quote: E34_REQUEST,
    }),
    grantDoc(34, dunmarrow, MAINT, "grant", "Project Pendulum", MAINT.a),
  ], { maxTokens: 12 }),
  mk(35, eastreach, DARK, "Project Halo", [
    defaultDoc(35, eastreach, DARK),
    requestDoc(35, eastreach, DARK, "req", "Project Halo"),
    grantDoc(35, eastreach, DARK, "grant", "Project Halo", DARK.a),
  ], { k: 1 }),
  mk(36, alderbrook, WORKSHOP, "Project Keystone", [
    defaultDoc(36, alderbrook, WORKSHOP),
    requestDoc(36, alderbrook, WORKSHOP, "req", "Project Keystone"),
    grantDoc(36, alderbrook, WORKSHOP, "grant", "Project Keystone", WORKSHOP.a),
    revokeDoc(36, alderbrook, WORKSHOP, "revoke", "Project Keystone", grantRef(36, "grant")),
  ], { k: 2 }),
  mk(37, bramblewick, KILN, "Project Fulcrum", [
    defaultDoc(37, bramblewick, KILN),
    contextDoc(37, bramblewick, "context", CONTEXT.e37),
    ...overflowRequests(37, bramblewick, KILN, "Project Fulcrum", 33),
    grantDoc(37, bramblewick, KILN, "grant", "Project Fulcrum", KILN.a),
  ]),
  mk(38, cinderfen, EQUIP, "Project Tandem", [
    defaultDoc(38, cinderfen, EQUIP),
    contextDoc(38, cinderfen, "policy", POLICIES.e38, { setting: EQUIP.setting }),
    requestDoc(38, cinderfen, EQUIP, "req", "Project Tandem"),
    grantDoc(38, cinderfen, EQUIP, "grant-a", "Project Tandem", EQUIP.a, {
      approver: "Mara Voss",
    }),
    grantDoc(38, cinderfen, EQUIP, "grant-b", "Project Tandem", EQUIP.b, {
      approver: "Idris Kane",
      recordedAt: T("2026-02-10T09:00:00Z"),
    }),
  ], { maxTokens: 24 }),
  mk(39, dunmarrow, MAINT, "Project Gear", [
    defaultDoc(39, dunmarrow, MAINT),
    requestDoc(39, dunmarrow, MAINT, "req", "Project Gear"),
    grantDoc(39, dunmarrow, MAINT, "grant", "Project Gear", MAINT.a),
  ], { maxTokens: 3 }),
  mk(40, eastreach, DARK, "Project Quiet", [
    defaultDoc(40, eastreach, DARK),
    requestDoc(40, eastreach, DARK, "req", "Project Quiet"),
    grantDoc(40, eastreach, DARK, "grant", "Project Quiet", DARK.a),
  ], { maxTokens: 15 }),
];
