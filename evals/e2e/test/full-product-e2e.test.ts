/**
 * Full-product E2E test suite.
 *
 * One hermetic run covers all eight pillars; each `test(...)` asserts the
 * pillar's own checks so a regression names the product surface that broke.
 * The runner creates `/tmp/opencode/cortex-e2e-<uuid>` and removes it in a
 * `finally` block, so the suite leaves nothing behind.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  PILLAR_IDS,
  PILLAR_TITLES,
  runFullProductE2E,
  type FullProductE2EResult,
  type PillarId,
  type PillarResult,
} from "../src/full-product-e2e.ts";

let result: FullProductE2EResult | undefined;

function pillar(id: PillarId): PillarResult {
  const found = result?.pillars.find((entry) => entry.id === id);
  if (!found) throw new Error(`pillar ${id} did not run`);
  return found;
}

function expectPassed(id: PillarId): void {
  const entry = pillar(id);
  const failed = entry.checks.filter((check) => !check.ok);
  const detail = [
    entry.error ? `error: ${entry.error}` : "",
    ...failed.map((check) => `${check.name}${check.detail ? ` (${check.detail})` : ""}`),
  ]
    .filter(Boolean)
    .join("\n");
  expect(entry.passed, detail).toBe(true);
  expect(entry.checks.length).toBeGreaterThan(0);
}

describe("Cortex v2 full-product E2E", () => {
  beforeAll(async () => {
    result = await runFullProductE2E({ log: () => undefined });
  }, 240_000);

  afterAll(() => {
    result = undefined;
  });

  test("all eight pillars ran", () => {
    expect(result).toBeDefined();
    expect(result!.pillars.map((entry) => entry.id)).toEqual([...PILLAR_IDS]);
    for (const id of PILLAR_IDS) {
      expect(result!.pillars.find((entry) => entry.id === id)?.title).toBe(PILLAR_TITLES[id]);
    }
  }, 10_000);

  test("Pillar 1 — daemon boot, /health 3 lights + Wave 28 telemetry", () => {
    expectPassed("daemon");
  }, 30_000);

  test("Pillar 2 — auth & scoped API-key lifecycle", () => {
    expectPassed("auth");
  }, 30_000);

  test("Pillar 3 — /ui operator surface and backing APIs", () => {
    expectPassed("ui");
  }, 60_000);

  test("Pillar 4 — ingest → auto-graph → enriched recall, contested beliefs & as_of", () => {
    expectPassed("ingest");
  }, 120_000);

  test("Pillar 5 — human curator governance", () => {
    expectPassed("curator");
  }, 60_000);

  test("Pillar 6 — forget() crypto-shredding cascade across base + Wave 27/28 tables", () => {
    expectPassed("forget");
  }, 60_000);

  test("Pillar 7 — canonical MCP server over stateless HTTP and stdio", () => {
    expectPassed("mcp");
  }, 180_000);

  test("Pillar 8 — cortex serve built-in /mcp endpoint", () => {
    expectPassed("daemon-mcp");
  }, 60_000);
});
