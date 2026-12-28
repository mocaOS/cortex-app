// Independent positive control for campaign build identity; hashes come from tmp files.
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyCampaignBuildIdentity } from "../src/p98-build-identity.ts";

const TREE = "a".repeat(64);
const TARBALL_A = "1".repeat(64);
const TARBALL_B = "2".repeat(64);
const DIR = mkdtempSync(join(tmpdir(), "p98-build-identity-"));
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

const sha256 = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

function lockDigest(contents: string): string {
  const path = join(DIR, "bun.lock");
  writeFileSync(path, contents, "utf8");
  return sha256(readFileSync(path, "utf8"));
}

type Input = Parameters<typeof verifyCampaignBuildIdentity>[0];
const clean = (overrides: Partial<Input> = {}): Input => ({
  expectedTreeDigest: TREE,
  observedTreeDigest: TREE,
  lockfileDigest: lockDigest("lock-v1"),
  expectedLockfileDigest: sha256("lock-v1"),
  packedTarballs: [
    { name: "@mocaos/cortex-core", sha256: TARBALL_A, resolvedFromRoot: true },
    { name: "@mocaos/cortex-mcp", sha256: TARBALL_B, resolvedFromRoot: true },
  ],
  ...overrides,
});

function rejected(result: { ok: boolean; errors: string[] }): void {
  expect(result.ok).toBe(false);
  expect(result.errors.length > 0 && result.errors.every((e) => typeof e === "string")).toBe(true);
}

describe("p98 campaign build identity", () => {
  test("accepts clean packed entries deterministically", () => {
    const first = verifyCampaignBuildIdentity(clean());
    expect(first).toEqual({ ok: true, errors: [] });
    expect(verifyCampaignBuildIdentity(clean())).toEqual(first);
  });

  test("rejects a package resolved from a sibling root", () => {
    rejected(verifyCampaignBuildIdentity(clean({ packedTarballs: [
      { name: "@mocaos/cortex-core", sha256: TARBALL_A, resolvedFromRoot: false },
    ] })));
  });

  test("rejects a changed lockfile and tree drift", () => {
    rejected(verifyCampaignBuildIdentity(clean({ lockfileDigest: lockDigest("lock-v2") })));
    rejected(verifyCampaignBuildIdentity(clean({ observedTreeDigest: "b".repeat(64) })));
  });

  test("rejects empty tarball lists and malformed sha256 digests", () => {
    rejected(verifyCampaignBuildIdentity(clean({ packedTarballs: [] })));
    rejected(verifyCampaignBuildIdentity(clean({ packedTarballs: [
      { name: "@mocaos/cortex-core", sha256: "not-a-sha256", resolvedFromRoot: true },
    ] })));
  });
});
