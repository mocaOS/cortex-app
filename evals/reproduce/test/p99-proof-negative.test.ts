/**
 * P99 proof-oracle negative controls (Spec 28 / wave 104).
 *
 * Independent consumer suite: a complete two-facet supported packet passes,
 * while a date-only packet that labels both date and approver as covered
 * fails, and a one-byte locator or quote slip fails against its exact control.
 */
import { describe, expect, test } from "bun:test";

import { assessProof } from "../src/p99-proof.ts";

interface Parent {
  scopeId: string;
  evidenceId: string;
  revision: string;
  content: string;
}

interface RequiredSlot {
  claim: string;
  quote: string;
  evidenceId: string;
}

interface SourceRef {
  ref: string;
  scopeId: string;
  evidenceId: string;
  revision: string;
  quote: string;
  locator: { unit: "utf8_byte"; start: number; end: number };
}

interface Packet {
  schema: "cortex/answer@1";
  instruction: false;
  outcome: "supported";
  stop: "covered";
  claims: { text: string; support: string[] }[];
  sources: SourceRef[];
  missing: string[];
  calls: { recall: number; composition: number };
}

const TEXT = new TextEncoder();
const SCOPE = "team-atlas";
const DATE_QUOTE = "Atlas maintenance is Monday, 12 January 2026.";
const APPROVER_QUOTE = "Approver: the change manager.";

const dateParent: Parent = {
  scopeId: SCOPE,
  evidenceId: "ev-maintenance",
  revision: "rev-maintenance-2",
  content: `Préface — α\n${DATE_QUOTE}\nOwner: facilities.`,
};

const approverParent: Parent = {
  scopeId: SCOPE,
  evidenceId: "ev-approval",
  revision: "rev-approval-3",
  content: `Préface — β\n${APPROVER_QUOTE}\nChange ID: CHG-42.`,
};

const parents: readonly Parent[] = [dateParent, approverParent];

const required: readonly RequiredSlot[] = [
  { claim: DATE_QUOTE, quote: DATE_QUOTE, evidenceId: dateParent.evidenceId },
  { claim: APPROVER_QUOTE, quote: APPROVER_QUOTE, evidenceId: approverParent.evidenceId },
];

function spanFor(parent: Parent, quote: string): { start: number; end: number } {
  const charIndex = parent.content.indexOf(quote);
  if (charIndex < 0) throw new Error(`fixture quote missing from parent: ${quote}`);
  const start = TEXT.encode(parent.content.slice(0, charIndex)).byteLength;
  const end = start + TEXT.encode(quote).byteLength;
  return { start, end };
}

function sourceFrom(parent: Parent, ref: string, quote: string, shift = 0): SourceRef {
  const span = spanFor(parent, quote);
  return {
    ref,
    scopeId: parent.scopeId,
    evidenceId: parent.evidenceId,
    revision: parent.revision,
    quote,
    locator: { unit: "utf8_byte", start: span.start + shift, end: span.end + shift },
  };
}

function packetWith(sources: SourceRef[], claims: Packet["claims"]): Packet {
  return {
    schema: "cortex/answer@1",
    instruction: false,
    outcome: "supported",
    stop: "covered",
    claims,
    sources,
    missing: [],
    calls: { recall: 1, composition: 0 },
  };
}

function completePacket(): Packet {
  return packetWith(
    [
      sourceFrom(dateParent, "s1", DATE_QUOTE),
      sourceFrom(approverParent, "s2", APPROVER_QUOTE),
    ],
    [
      { text: DATE_QUOTE, support: ["s1"] },
      { text: APPROVER_QUOTE, support: ["s2"] },
    ],
  );
}

describe("p99 proof negative controls", () => {
  test("accepts the matched complete two-facet supported packet", () => {
    const result = assessProof(completePacket(), parents, required);
    expect(result.ok).toBe(true);
    expect(result.missing).toEqual([]);
  });

  test("rejects covered answer built from date-only evidence with the approver missing", () => {
    const dateOnly = packetWith(
      [sourceFrom(dateParent, "s1", DATE_QUOTE)],
      [{ text: DATE_QUOTE, support: ["s1"] }],
    );
    const result = assessProof(dateOnly, parents, required);
    expect(result.ok).toBe(false);
    expect(result.missing.length).toBeGreaterThan(0);
    expect(result.missing.join(" ").toLowerCase()).toContain("approver");
  });

  test("rejects an approver claim falsely linked to the date-only source quote", () => {
    const forged = packetWith(
      [sourceFrom(dateParent, "s1", DATE_QUOTE)],
      [
        { text: DATE_QUOTE, support: ["s1"] },
        { text: APPROVER_QUOTE, support: ["s1"] },
      ],
    );
    const result = assessProof(forged, parents, required);
    expect(result.ok).toBe(false);
    expect(result.missing.length).toBeGreaterThan(0);
    expect(result.missing.join(" ").toLowerCase()).toContain("approver");
  });

  test("rejects a one-byte shifted UTF-8 locator window against its exact control", () => {
    const slipped = completePacket();
    const dateSource = slipped.sources[0]!;
    dateSource.locator = {
      unit: "utf8_byte",
      start: dateSource.locator.start + 1,
      end: dateSource.locator.end + 1,
    };
    const result = assessProof(slipped, parents, required);
    expect(result.ok).toBe(false);
    expect(result.missing.length).toBeGreaterThan(0);
  });

  test("rejects a one-byte quote mutation with unchanged locator", () => {
    const mutated = completePacket();
    const dateSource = mutated.sources[0]!;
    dateSource.quote = `${dateSource.quote.slice(0, -1)}?`;
    const result = assessProof(mutated, parents, required);
    expect(result.ok).toBe(false);
    expect(result.missing.length).toBeGreaterThan(0);
  });
});
