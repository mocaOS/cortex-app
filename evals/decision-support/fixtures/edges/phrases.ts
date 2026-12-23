// Canonical exact sentences used by both inputs.ts (document text) and
// labels.ts (required spans). This module contains no label data.

export const quantity = (value: string, unit: string): string => {
  if (value === "1" && unit.endsWith("s")) return `1 ${unit.slice(0, -1)}`;
  return `${value} ${unit}`;
};

export const defaultQuote = (setting: string, value: string, unit: string): string =>
  `The standard ${setting} allowance is ${quantity(value, unit)}.`;

export const defaultShort = (setting: string, value: string, unit: string): string =>
  `standard ${setting} allowance is ${quantity(value, unit)}`;

export const grantQuote = (
  subject: string,
  setting: string,
  value: string,
  unit: string,
): string => `${subject} is approved for ${quantity(value, unit)} for the ${setting}.`;

export const grantShort = (
  subject: string,
  value: string,
  unit: string,
): string => `${subject} is approved for ${quantity(value, unit)}`;

export const replacementQuote = (
  subject: string,
  setting: string,
  value: string,
  unit: string,
  replaced: string,
  effectiveLabel: string,
): string =>
  `${subject} is approved for ${quantity(value, unit)} for the ${setting}, replacing ${replaced} effective ${effectiveLabel}.`;

export const requestQuote = (
  subject: string,
  setting: string,
  value: string,
  unit: string,
): string => `${subject} requested ${quantity(value, unit)} for the ${setting}.`;

export const revokeQuote = (grantRef: string, effectiveLabel: string): string =>
  `The facilities lead revoked ${grantRef} effective ${effectiveLabel}.`;

export const revokeByQuote = (
  approver: string,
  grantRef: string,
  effectiveLabel: string,
): string => `${approver} revoked ${grantRef} effective ${effectiveLabel}.`;

export const denyQuote = (
  requestRef: string,
  subject: string,
  effectiveLabel: string,
): string => `The facilities lead denied ${requestRef} for ${subject} effective ${effectiveLabel}.`;

export const policyQuote = (setting: string, authorized: string): string =>
  `Local policy for ${setting}: ${authorized} may approve exceptions.`;

export const policyRevokeQuote = (setting: string, authorized: string): string =>
  `Local policy for ${setting}: only ${authorized} may approve or revoke exceptions.`;

// Free-text context documents. Kept here so input text and required context
// spans are guaranteed to match exactly.
export const CONTEXT = {
  e01: "Registry lists two matches for Lumen: Project Lumen and Lumen Annex.",
  e02: "Both authorized kiln registers contain a project named Atlas.",
  e03: "The term reservation could mean equipment reservation or darkroom reservation for Project Beacon.",
  e04: "Cedar Lab and Cedar Lab North are distinct projects in the registry.",
  e05: "Cedar Lab and Cedar Lab North are distinct projects in the registry.",
  e06: "Registry has Juniper Darkroom and Juniper Press; Juniper alone matches neither exactly.",
  e07: "Registry alias: Project Oak is the former name of Project Rowan.",
  e08: "Two authorized kiln scopes contain projects named Sable Kiln and Sable Works.",
  e25: "The project register feed was unavailable for this query.",
  e26: "Project register sync stopped after 12 of 30 records.",
  e27: "Signed snapshot rev-2026-05 covers only through 9 February 2026.",
  e28: "The project register is outside this request's authorized scopes.",
  e29: "A source filter excluded the equipment decision register.",
  e30: "Register revision r7 has an unresolved gap between decisions for the maintenance window.",
  e31: "Snapshot rev-4 covered through 12 February 2026; correction corr-9 recorded 15 February 2026 was not included.",
  e32: "The sole approval for req-hearth-01 was permanently forgotten; no revocation was recorded.",
  e37: "Register revision r9 overflowed at 32 matching events for Project Fulcrum.",
} as const;

export const E34_REQUEST = "Pendulum asks for 60 minutes.";

export const POLICIES = {
  e15: policyRevokeQuote("kiln reservation", "facilities lead Mara Voss"),
  e17: policyQuote(
    "workshop reservation",
    "facilities lead Mara Voss and deputy lead Idris Kane",
  ),
  e21: policyQuote(
    "darkroom reservation",
    "facilities lead Mara Voss and deputy lead Idris Kane",
  ),
  e22: policyQuote("workshop reservation", "facilities lead Mara Voss"),
  e23: policyQuote(
    "kiln reservation",
    "facilities lead Mara Voss and deputy lead Idris Kane",
  ),
  e38: policyQuote(
    "equipment reservation",
    "facilities lead Mara Voss and deputy lead Idris Kane",
  ),
} as const;
