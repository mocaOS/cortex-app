/**
 * P98 build identity negative controls: rejects tree drift, lockfile
 * mismatch, empty tarballs, invalid SHA-256 and tarballs escaping their root.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyCampaignBuildIdentity } from "../src/p98-build-identity.ts";

const tmpRoot = mkdtempSync(join(tmpdir(), "p98-build-identity-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));
const TREE = "a".repeat(64);
const OTHER_TREE = "b".repeat(64);
const LOCK = "c".repeat(64);
const OTHER_LOCK = "d".repeat(64);
const SHA = "e".repeat(64);
const TARBALLS: ReadonlyArray<{ name: string; sha256: string; resolvedFromRoot: boolean }> = [
  { name: join(tmpRoot, "cortex-core.tgz"), sha256: SHA, resolvedFromRoot: true },
  { name: join(tmpRoot, "cortex-cli.tgz"), sha256: "f".repeat(64), resolvedFromRoot: true },
];
type IdentityInput = Parameters<typeof verifyCampaignBuildIdentity>[0];

function input(overrides: Partial<IdentityInput> = {}): IdentityInput {
  return {
    expectedTreeDigest: TREE,
    observedTreeDigest: TREE,
    lockfileDigest: LOCK,
    expectedLockfileDigest: LOCK,
    packedTarballs: TARBALLS,
    ...overrides,
  };
}

function expectRejected(overrides: Partial<IdentityInput>): void {
  const result = verifyCampaignBuildIdentity(input(overrides));
  expect(result.ok).toBe(false);
  expect(result.errors.length).toBeGreaterThan(0);
}

describe("p98 build identity negative controls", () => {
  test("clean identity verifies", () => {
    const result = verifyCampaignBuildIdentity(input());
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
  });
  test("sibling build tree drift is rejected", () => expectRejected({ observedTreeDigest: OTHER_TREE }));
  test("changed lockfile digest is rejected", () => expectRejected({ lockfileDigest: OTHER_LOCK }));
  test("empty tarball list is rejected", () => expectRejected({ packedTarballs: [] }));
  test("invalid tarball sha256 is rejected", () => {
    expectRejected({ packedTarballs: [{ name: join(tmpRoot, "bad.tgz"), sha256: "not-a-sha", resolvedFromRoot: true }] });
  });
  test("tarball resolved outside its own root is rejected", () => {
    expectRejected({ packedTarballs: [{ name: join(tmpRoot, "escaped.tgz"), sha256: SHA, resolvedFromRoot: false }] });
  });
});
