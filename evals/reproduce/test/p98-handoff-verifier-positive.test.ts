import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyFinalQualificationHandoff } from "../src/p98-handoff-verifier.ts";
const FROZEN_DIGEST = "4d0b19afb1f6addd6461e3656b42f471fe53e1633da3036bf52b964a88baffac";
const STALE_DIGEST = "11".repeat(32);
type HandoffInput = Parameters<typeof verifyFinalQualificationHandoff>[0];
const cleanHandoff = (): HandoffInput => ({
  frozenDigest: FROZEN_DIGEST,
  methodsReview: { digest: FROZEN_DIGEST, verdict: "pass" },
  integrityReview: { digest: FROZEN_DIGEST, verdict: "pass" },
  rollbackVerified: true,
  tombstonePreservedAfterRollback: true,
  gatesAllPassed: true,
  unmeasuredTracks: [],
});
function replayFromRestoredState(input: HandoffInput): HandoffInput {
  const dir = mkdtempSync(join(tmpdir(), "p98-handoff-"));
  try {
    const path = join(dir, "restored-handoff.json");
    writeFileSync(path, JSON.stringify(input));
    return JSON.parse(readFileSync(path, "utf8")) as HandoffInput;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
describe("P98 handoff verifier — positive control", () => {
  test("clean handoff on exact frozen digest is eligible with no errors", () => {
    const result = verifyFinalQualificationHandoff(replayFromRestoredState(cleanHandoff()));
    expect(result.ok).toBe(true);
    expect(result.canonicalPromotionEligible).toBe(true);
    expect(result.errors).toEqual([]);
  });
  test("stale review digest blocks the handoff", () => {
    const staleMethods = { ...cleanHandoff(), methodsReview: { digest: STALE_DIGEST, verdict: "pass" as const } };
    const staleIntegrity = { ...cleanHandoff(), integrityReview: { digest: STALE_DIGEST, verdict: "pass" as const } };
    for (const input of [staleMethods, staleIntegrity]) {
      const result = verifyFinalQualificationHandoff(input);
      expect(result.ok).toBe(false);
      expect(result.canonicalPromotionEligible).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    }
  });
  test("unmeasured track withholds canonical promotion eligibility", () => {
    const result = verifyFinalQualificationHandoff({ ...cleanHandoff(), unmeasuredTracks: ["tier-ladder"] });
    expect(result.ok).toBe(true);
    expect(result.canonicalPromotionEligible).toBe(false);
  });
  test("rollback, tombstone, review verdict or gate failure blocks", () => {
    const variants: HandoffInput[] = [
      { ...cleanHandoff(), rollbackVerified: false },
      { ...cleanHandoff(), tombstonePreservedAfterRollback: false },
      { ...cleanHandoff(), methodsReview: { digest: FROZEN_DIGEST, verdict: "blocked" } },
      { ...cleanHandoff(), integrityReview: { digest: FROZEN_DIGEST, verdict: "blocked" } },
      { ...cleanHandoff(), gatesAllPassed: false },
    ];
    for (const input of variants) {
      const result = verifyFinalQualificationHandoff(input);
      expect(result.ok).toBe(false);
      expect(result.canonicalPromotionEligible).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    }
  });
});
