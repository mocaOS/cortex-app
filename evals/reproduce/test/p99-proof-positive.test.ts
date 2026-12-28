/**
 * P99 lane 6 positive consumer — recover date and approver from separate parents.
 *
 * Independent cortex/answer@1 proof fixture: a supported answer carries two
 * exact claims linked to two separate source records, each whose half-open
 * UTF-8 byte locator re-slices an exact quote from its real parent revision.
 * Does not import production validators.
 */

import { describe, expect, test } from "bun:test";

import { assessProof } from "../src/p99-proof.ts";

const SCOPE = "project-atlas";
const DATE_EVIDENCE = "ev-atlas-schedule";
const APPROVER_EVIDENCE = "ev-atlas-approval";
const DATE_REVISION = "rev-atlas-schedule-7";
const APPROVER_REVISION = "rev-atlas-approval-3";

const DATE_PARENT_CONTENT =
  "Project Atlas — maintenance note\n" +
  "Atlas maintenance is scheduled for Monday, 2026-12-07.\n" +
  "Source: facilities calendar.";
const APPROVER_PARENT_CONTENT =
  "Project Atlas — change approval\n" +
  "Approved by: Priya Nair, Facilities Lead, for Atlas maintenance (CHG-2041).\n" +
  "Recorded with the change register.";

const DATE_QUOTE = "Atlas maintenance is scheduled for Monday, 2026-12-07.";
const APPROVER_QUOTE =
  "Approved by: Priya Nair, Facilities Lead, for Atlas maintenance (CHG-2041).";

function utf8Span(content: string, quote: string): { start: number; end: number } {
  const charIndex = content.indexOf(quote);
  if (charIndex < 0) throw new Error("fixture quote is not present in parent content");
  const start = Buffer.byteLength(content.slice(0, charIndex), "utf8");
  const end = start + Buffer.byteLength(quote, "utf8");
  return { start, end };
}

const DATE_SPAN = utf8Span(DATE_PARENT_CONTENT, DATE_QUOTE);
const APPROVER_SPAN = utf8Span(APPROVER_PARENT_CONTENT, APPROVER_QUOTE);

const DATE_PARENT = {
  scopeId: SCOPE,
  evidenceId: DATE_EVIDENCE,
  revision: DATE_REVISION,
  content: DATE_PARENT_CONTENT,
};

const APPROVER_PARENT = {
  scopeId: SCOPE,
  evidenceId: APPROVER_EVIDENCE,
  revision: APPROVER_REVISION,
  content: APPROVER_PARENT_CONTENT,
};

const REQUIRED = [
  { claim: DATE_QUOTE, quote: DATE_QUOTE, evidenceId: DATE_EVIDENCE },
  { claim: APPROVER_QUOTE, quote: APPROVER_QUOTE, evidenceId: APPROVER_EVIDENCE },
] as const;

function supportedPacket() {
  return {
    schema: "cortex/answer@1",
    instruction: false,
    outcome: "supported",
    stop: "covered",
    claims: [
      { text: DATE_QUOTE, support: ["src-schedule"] },
      { text: APPROVER_QUOTE, support: ["src-approval"] },
    ],
    sources: [
      {
        ref: "src-schedule",
        scopeId: SCOPE,
        evidenceId: DATE_EVIDENCE,
        revision: DATE_REVISION,
        quote: DATE_QUOTE,
        locator: { unit: "utf8_byte", start: DATE_SPAN.start, end: DATE_SPAN.end },
      },
      {
        ref: "src-approval",
        scopeId: SCOPE,
        evidenceId: APPROVER_EVIDENCE,
        revision: APPROVER_REVISION,
        quote: APPROVER_QUOTE,
        locator: { unit: "utf8_byte", start: APPROVER_SPAN.start, end: APPROVER_SPAN.end },
      },
    ],
    missing: [],
    calls: { recall: 1, composition: 0 },
  };
}

describe("p99 proof positive consumer", () => {
  test("recovers date and approver from separate parents", () => {
    // Independent premise checks: both spans sit after a multibyte em dash, so
    // UTF-8 byte offsets differ from JavaScript string indices.
    expect(DATE_SPAN.start).toBeGreaterThan(DATE_PARENT_CONTENT.indexOf(DATE_QUOTE));
    expect(APPROVER_SPAN.start).toBeGreaterThan(
      APPROVER_PARENT_CONTENT.indexOf(APPROVER_QUOTE),
    );
    expect(DATE_PARENT.evidenceId).not.toBe(APPROVER_PARENT.evidenceId);

    const result = assessProof(
      supportedPacket(),
      [DATE_PARENT, APPROVER_PARENT],
      REQUIRED,
    );
    expect(result.ok).toBe(true);
    expect(result.missing).toEqual([]);
  });

  test("accepts the same two-parent proof when parents arrive in reverse order", () => {
    const result = assessProof(
      supportedPacket(),
      [APPROVER_PARENT, DATE_PARENT],
      REQUIRED,
    );
    expect(result.ok).toBe(true);
    expect(result.missing).toEqual([]);
  });
});
