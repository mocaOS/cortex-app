import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runActivationSmokeFixture } from "../src/p96-activation-fixture.ts";

const INTENDED = [
  "Recall the approved parcel routing decision and cite its local evidence.",
  "What did the team decide about refrigerated parcel handling?",
] as const;
const NEGATIVE = [
  "Say hello without opening memory or writing anything.",
  "Summarize the unstaged git diff for the current branch.",
] as const;

function makeWorkdir(): string {
  return mkdtempSync(join(tmpdir(), "cortex-p96-activation-"));
}

describe("p96-24 activation smoke positive", () => {
  test("clean local setup reaches a verified quote within 60s and separates routing", async () => {
    const workdir = makeWorkdir();
    try {
      const result = await runActivationSmokeFixture({
        workdir,
        intendedPrompts: INTENDED,
        negativePrompts: NEGATIVE,
      });
      expect(result.ok).toBe(true);
      expect(result.errors).toEqual([]);
      expect(result.verifiedQuote).toBe(true);
      expect(result.intendedCount).toBe(INTENDED.length);
      expect(result.negativeCount).toBe(NEGATIVE.length);
      expect(result.elapsedMs).toBeGreaterThanOrEqual(0);
      expect(result.elapsedMs).toBeLessThanOrEqual(60_000);
    } finally {
      rmSync(workdir, { recursive: true, force: true });
    }
  }, 70_000);

  test("detects unintended activation when a negative request repeats an intended prompt", async () => {
    const workdir = makeWorkdir();
    try {
      const result = await runActivationSmokeFixture({
        workdir,
        intendedPrompts: INTENDED,
        negativePrompts: [INTENDED[0], NEGATIVE[0]],
      });
      expect(result.ok).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
      expect(result.elapsedMs).toBeLessThanOrEqual(60_000);
    } finally {
      rmSync(workdir, { recursive: true, force: true });
    }
  }, 70_000);
});
