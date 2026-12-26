/**
 * Controls for the P82 checkout drift and path-ownership guard.
 *
 * Covers the schema constant, clean checkouts, tree drift, unrelated user path
 * collisions, forbidden paths, digest comparison by one changed token, and a
 * reversible delta / recovery recipe on a disposable directory copy.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

import {
  P82_INTEGRATION_SAFETY_SCHEMA,
  verifyCheckoutDriftGuard,
  type CheckoutDriftInput,
} from "../src/p82-integration-safety.ts";

const TMP_ROOT = existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir();
const cleanups: Array<() => void> = [];
afterAll(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(TMP_ROOT, prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function baseInput(
  overrides: Partial<CheckoutDriftInput> = {},
): CheckoutDriftInput {
  return {
    expectedBaseTree: "a".repeat(40),
    observedLiveTree: "a".repeat(40),
    touchedPaths: ["evals/reproduce/src/p82-integration-safety.ts"],
    unrelatedUserPaths: ["apps/skills-portal/README.md"],
    forbiddenPaths: ["packages/core/src/index.ts"],
    ...overrides,
  };
}

function digestOfTree(root: string, relativePaths: readonly string[]): string {
  const hash = createHash("sha256");
  for (const path of [...relativePaths].sort()) {
    hash.update(`F:${path}:`);
    hash.update(readFileSync(join(root, path)));
    hash.update("\n");
  }
  return hash.digest("hex");
}

describe("p82 integration safety schema", () => {
  test("exposes the versioned schema constant", () => {
    expect(P82_INTEGRATION_SAFETY_SCHEMA).toBe(
      "cortex/p82-integration-safety@1",
    );
  });
});

describe("verifyCheckoutDriftGuard", () => {
  test("permits writes when tree and touched paths are safe", () => {
    const audit = verifyCheckoutDriftGuard(baseInput());
    expect(audit).toEqual({
      schema: P82_INTEGRATION_SAFETY_SCHEMA,
      safeToWrite: true,
      driftDetected: false,
      unrelatedCollisionDetected: false,
      forbiddenPathTouched: false,
      reasons: [],
    });
  });

  test("detects checkout drift when tree digests differ", () => {
    const expectedBaseTree = "a".repeat(40);
    const observedLiveTree = `${"a".repeat(39)}b`;
    const audit = verifyCheckoutDriftGuard(
      baseInput({ expectedBaseTree, observedLiveTree }),
    );
    expect(audit.safeToWrite).toBe(false);
    expect(audit.driftDetected).toBe(true);
    expect(audit.unrelatedCollisionDetected).toBe(false);
    expect(audit.forbiddenPathTouched).toBe(false);
    expect(audit.reasons).toHaveLength(1);
    expect(audit.reasons[0]).toContain(expectedBaseTree);
    expect(audit.reasons[0]).toContain(observedLiveTree);
  });

  test("detects a single-character digest mismatch", () => {
    const base = "f".repeat(40);
    const changedLast = `${"f".repeat(39)}0`;
    const changedFirst = `0${"f".repeat(39)}`;
    for (const observedLiveTree of [changedLast, changedFirst]) {
      const audit = verifyCheckoutDriftGuard(
        baseInput({
          expectedBaseTree: base,
          observedLiveTree,
          touchedPaths: [],
          unrelatedUserPaths: [],
          forbiddenPaths: [],
        }),
      );
      expect(audit.driftDetected).toBe(true);
      expect(audit.safeToWrite).toBe(false);
    }
  });

  test("detects collisions with unrelated user paths", () => {
    const touchedPaths = [
      "evals/reproduce/src/p82-integration-safety.ts",
      "apps/skills-portal/README.md",
    ];
    const audit = verifyCheckoutDriftGuard(
      baseInput({
        touchedPaths,
        unrelatedUserPaths: ["apps/skills-portal/README.md"],
      }),
    );
    expect(audit.safeToWrite).toBe(false);
    expect(audit.driftDetected).toBe(false);
    expect(audit.unrelatedCollisionDetected).toBe(true);
    expect(audit.forbiddenPathTouched).toBe(false);
    expect(audit.reasons).toHaveLength(1);
    expect(audit.reasons[0]).toContain("apps/skills-portal/README.md");
  });

  test("detects forbidden paths even when they are not unrelated", () => {
    const audit = verifyCheckoutDriftGuard(
      baseInput({
        touchedPaths: [
          "evals/reproduce/src/p82-integration-safety.ts",
          "packages/core/src/index.ts",
        ],
        forbiddenPaths: ["packages/core/src/index.ts"],
      }),
    );
    expect(audit.safeToWrite).toBe(false);
    expect(audit.driftDetected).toBe(false);
    expect(audit.unrelatedCollisionDetected).toBe(false);
    expect(audit.forbiddenPathTouched).toBe(true);
    expect(audit.reasons).toHaveLength(1);
    expect(audit.reasons[0]).toContain("packages/core/src/index.ts");
  });

  test("reports every violation together and never marks the write safe", () => {
    const audit = verifyCheckoutDriftGuard(
      baseInput({
        expectedBaseTree: "a".repeat(40),
        observedLiveTree: "b".repeat(40),
        touchedPaths: [
          "packages/core/src/index.ts",
          "apps/skills-portal/README.md",
          "evals/reproduce/src/p82-integration-safety.ts",
        ],
        unrelatedUserPaths: ["apps/skills-portal/README.md"],
        forbiddenPaths: ["packages/core/src/index.ts"],
      }),
    );
    expect(audit.schema).toBe(P82_INTEGRATION_SAFETY_SCHEMA);
    expect(audit.safeToWrite).toBe(false);
    expect(audit.driftDetected).toBe(true);
    expect(audit.unrelatedCollisionDetected).toBe(true);
    expect(audit.forbiddenPathTouched).toBe(true);
    expect(audit.reasons).toHaveLength(3);
    expect(audit.reasons.join("\n")).toContain(
      "apps/skills-portal/README.md",
    );
    expect(audit.reasons.join("\n")).toContain("packages/core/src/index.ts");
  });

  test("allows touched paths that are neither unrelated nor forbidden", () => {
    const audit = verifyCheckoutDriftGuard(
      baseInput({
        touchedPaths: [
          "evals/reproduce/src/p82-integration-safety.ts",
          "evals/reproduce/test/p82-integration-safety.test.ts",
        ],
        unrelatedUserPaths: ["apps/skills-portal/README.md"],
        forbiddenPaths: ["packages/core/src/index.ts"],
      }),
    );
    expect(audit.safeToWrite).toBe(true);
    expect(audit.reasons).toEqual([]);
  });
});

describe("reversible delta and recovery recipe", () => {
  test("rolls back owned files while retaining unrelated edits", () => {
    const root = tempDir("p82-integration-recovery-");
    const ownedPath = "evals/reproduce/src/p82-integration-safety.ts";
    const unrelatedPath = "apps/skills-portal/README.md";
    const originalOwned = "export const version = 1;\n";
    const unrelatedEdit = "user notes: keep me\n";

    writeFile(join(root, ownedPath), originalOwned);
    writeFile(join(root, unrelatedPath), "original readme\n");

    const baseTree = digestOfTree(root, [ownedPath, unrelatedPath]);

    // Unrelated user edit must not be part of this lane's write set.
    writeFile(join(root, unrelatedPath), unrelatedEdit);
    // The guard sees the live tree differs from the expected base and stops.
    const preWriteTree = digestOfTree(root, [ownedPath, unrelatedPath]);
    const blocked = verifyCheckoutDriftGuard({
      expectedBaseTree: baseTree,
      observedLiveTree: preWriteTree,
      touchedPaths: [ownedPath],
      unrelatedUserPaths: [unrelatedPath],
      forbiddenPaths: ["packages/core/src/index.ts"],
    });
    expect(blocked.driftDetected).toBe(true);
    expect(blocked.safeToWrite).toBe(false);

    // Recovery recipe: restore the expected base on a disposable copy only,
    // apply the reversible owned delta, then remove the delta again.
    writeFile(join(root, unrelatedPath), "original readme\n");
    const restoredBaseTree = digestOfTree(root, [ownedPath, unrelatedPath]);
    expect(restoredBaseTree).toBe(baseTree);
    expect(readFileSync(join(root, unrelatedPath), "utf8")).toBe(
      "original readme\n",
    );

    const allowed = verifyCheckoutDriftGuard({
      expectedBaseTree: restoredBaseTree,
      observedLiveTree: restoredBaseTree,
      touchedPaths: [ownedPath],
      unrelatedUserPaths: [unrelatedPath],
      forbiddenPaths: ["packages/core/src/index.ts"],
    });
    expect(allowed.safeToWrite).toBe(true);

    writeFile(join(root, ownedPath), "export const version = 2;\n");
    const appliedTree = digestOfTree(root, [ownedPath, unrelatedPath]);
    expect(appliedTree).not.toBe(restoredBaseTree);

    // Roll back only the owned path and retain the unrelated user edit.
    writeFile(join(root, unrelatedPath), unrelatedEdit);
    writeFile(join(root, ownedPath), originalOwned);
    const recoveredTree = digestOfTree(root, [ownedPath, unrelatedPath]);
    const recoveredGuard = verifyCheckoutDriftGuard({
      expectedBaseTree: appliedTree,
      observedLiveTree: appliedTree,
      touchedPaths: [ownedPath],
      unrelatedUserPaths: [unrelatedPath],
      forbiddenPaths: ["packages/core/src/index.ts"],
    });
    expect(recoveredGuard.safeToWrite).toBe(true);
    expect(readFileSync(join(root, ownedPath), "utf8")).toBe(originalOwned);
    expect(readFileSync(join(root, unrelatedPath), "utf8")).toBe(
      unrelatedEdit,
    );
    expect(recoveredTree).not.toBe(appliedTree);
  });
});
