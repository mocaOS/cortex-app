/**
 * Independent positive consumer control for the proposed p92-24 rebuild oracle.
 *
 * runRebuildOracle must replay a small controlled sequence against disposable
 * stores and report positive checks with no errors. checkSection must accept
 * exact current text and null-for-null, while rejecting stale or mismatched text.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

import { checkSection, runRebuildOracle } from "../src/p92-rebuild.ts";

describe("p92 rebuild oracle positive control", () => {
  test("small replay reports checks with no errors under an isolated temp root", async () => {
    const sandbox = mkdtempSync(join(tmpdir(), "p92-rebuild-"));
    const priorTmp = process.env.TMPDIR;
    process.env.TMPDIR = sandbox;
    try {
      const first = await runRebuildOracle(1, 2);
      expect(Number.isInteger(first.checks)).toBe(true);
      expect(first.checks).toBeGreaterThan(0);
      expect(Array.isArray(first.errors)).toBe(true);
      expect(first.errors).toEqual([]);

      const again = await runRebuildOracle(1, 2);
      expect(again.checks).toBeGreaterThan(0);
      expect(again.errors).toEqual([]);
    } finally {
      if (priorTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = priorTmp;
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test("checkSection accepts an exact current section and rejects mismatches", () => {
    const current = "Route A serves north.";
    expect(checkSection({ status: "active", text: current }, current)).toBe(true);
    expect(checkSection({ status: "active", text: "Route B serves north." }, current)).toBe(false);
    expect(checkSection({ status: "active", text: null }, current)).toBe(false);
    expect(checkSection({ status: "withheld_pending_repair", text: current }, current)).toBe(false);
  });

  test("checkSection rejects stale text when the expected section is withheld", () => {
    const stale = "Route A serves north.";
    expect(checkSection({ status: "withheld_pending_repair", text: null }, null)).toBe(true);
    expect(checkSection({ status: "contested", text: null }, null)).toBe(true);
    expect(checkSection({ status: "unknown", text: null }, null)).toBe(true);
    expect(checkSection({ status: "withheld_pending_repair", text: stale }, null)).toBe(false);
    expect(checkSection({ status: "contested", text: stale }, null)).toBe(false);
    expect(checkSection({ status: "active", text: stale }, null)).toBe(false);
  });
});
