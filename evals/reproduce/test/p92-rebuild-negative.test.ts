/**
 * Independent negative controls for the p92 rebuild oracle.
 *
 * Consumer-only: imports the proposed oracle and section checker from
 * ../src/p92-rebuild.ts. A small disposable replay must finish cleanly, while
 * injected corruptions (stale, rewritten, missing, withheld or contested
 * section text) must be reported as mismatches by checkSection.
 */

import { describe, expect, test } from "bun:test";

import { checkSection, runRebuildOracle } from "../src/p92-rebuild.ts";

const EXPECTED = "Blue for ordinary parcels.";

describe("p92 rebuild oracle negative controls", () => {
  test("small replay completes with evidence of checks and no errors", async () => {
    const result = await runRebuildOracle(1, 2);
    expect(Array.isArray(result.errors)).toBe(true);
    expect(result.errors).toEqual([]);
    expect(Number.isInteger(result.checks)).toBe(true);
    expect(result.checks).toBeGreaterThan(0);
  });

  test("checkSection accepts current text and absent text only", () => {
    expect(checkSection({ status: "active", text: EXPECTED }, EXPECTED)).toBe(true);
    expect(
      checkSection({ status: "withheld_pending_repair", text: null }, null),
    ).toBe(true);
    expect(checkSection({ status: "unknown", text: null }, null)).toBe(true);
    expect(checkSection({ status: "contested", text: null }, null)).toBe(true);
  });

  test("injected no-op rewrite or stale text fails exact match", () => {
    const corruptions = [
      { status: "active", text: "Green for ordinary parcels." },
      { status: "active", text: `${EXPECTED} ` },
      { status: "withheld_pending_repair", text: EXPECTED },
      { status: "contested", text: EXPECTED },
      { status: "unknown", text: EXPECTED },
      { status: "active", text: null },
    ];
    for (const section of corruptions) {
      expect(checkSection(section, EXPECTED)).toBe(false);
    }
  });

  test("null expectation rejects any retained stale text for every status", () => {
    for (const status of [
      "active",
      "withheld_pending_repair",
      "contested",
      "unknown",
    ]) {
      expect(checkSection({ status, text: EXPECTED }, null)).toBe(false);
    }
  });
});
