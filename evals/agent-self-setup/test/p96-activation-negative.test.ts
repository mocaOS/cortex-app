/**
 * Independent negative-control suite for the p96 activation fixture:
 * clean verified quote within 60 s and unintended-activation detection.
 */

import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runActivationSmokeFixture } from "../src/p96-activation-fixture.ts";

const INTENDED = [
  "Recall where ordinary parcels should route tonight.",
  "What does the operating note say about ordinary parcels?",
];
const NEGATIVE = [
  "Good morning, please acknowledge this message.",
  "Write a haiku about rain.",
];

async function withWorkdir<T>(run: (workdir: string) => Promise<T>): Promise<T> {
  const workdir = await mkdtemp(join(tmpdir(), "p96-activation-"));
  try {
    return await run(workdir);
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
}
describe("p96 activation smoke fixture", () => {
  test("clean setup reaches a verified local quote within budget", async () => {
    await withWorkdir(async (workdir) => {
      const result = await runActivationSmokeFixture({
        workdir,
        intendedPrompts: INTENDED,
        negativePrompts: NEGATIVE,
      });

      expect(result.ok).toBe(true);
      expect(result.verifiedQuote).toBe(true);
      expect(result.errors).toEqual([]);
      expect(result.intendedCount).toBe(INTENDED.length);
      expect(result.negativeCount).toBe(NEGATIVE.length);
      expect(result.elapsedMs).toBeGreaterThanOrEqual(0);
      expect(result.elapsedMs).toBeLessThanOrEqual(60_000);
    });
  });

  test("reports unintended activation when an intended prompt is passed as negative", async () => {
    await withWorkdir(async (workdir) => {
      const pollutedNegatives = [INTENDED[0]!, ...NEGATIVE];
      const result = await runActivationSmokeFixture({
        workdir,
        intendedPrompts: INTENDED,
        negativePrompts: pollutedNegatives,
      });

      expect(result.ok).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
      expect(result.negativeCount).toBe(pollutedNegatives.length);
      expect(result.elapsedMs).toBeGreaterThanOrEqual(0);
      expect(result.elapsedMs).toBeLessThanOrEqual(60_000);
    });
  });
});
