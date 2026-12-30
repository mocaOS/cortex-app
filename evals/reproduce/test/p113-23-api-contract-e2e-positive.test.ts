/**
 * Wave 113 p113-23 (Lane 7, positive) — End-to-end API contract verifier on
 * clean, self-identical temp core trees.
 *
 * Stages two independent copies of packages/core outside the repository and
 * drives runP109ApiContractVerifier() end-to-end: declaration emit + diff,
 * runtime export key comparison, public consumer typecheck, internal leak
 * detection, and verifier-owned temp work directory cleanup.
 */
import { describe, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  P109_API_CONTRACT_SCHEMA,
  runP109ApiContractVerifier,
} from "../src/p109-api-contract.ts";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SOURCE_CORE_ROOT = join(REPO_ROOT, "packages", "core");
const TMP_BASE = existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir();

function countPublicSourceTs(dir: string): number {
  let count = 0;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === "internal") continue;
      count += countPublicSourceTs(full);
    } else if (entry.endsWith(".ts")) {
      count += 1;
    }
  }
  return count;
}

function stageTempCoreRepo(repoRoot: string): void {
  const coreRoot = join(repoRoot, "packages", "core");
  mkdirSync(coreRoot, { recursive: true });
  cpSync(join(SOURCE_CORE_ROOT, "src"), join(coreRoot, "src"), {
    recursive: true,
  });
  cpSync(join(SOURCE_CORE_ROOT, "package.json"), join(coreRoot, "package.json"));
  symlinkSync(join(REPO_ROOT, "node_modules"), join(repoRoot, "node_modules"), "dir");
}

describe("p113-23 API contract verifier end-to-end positive", () => {
  test(
    "clean self-identical temp core trees pass the full verifier and clean up its work dir",
    () => {
      const fixtureRoot = mkdtempSync(
        join(TMP_BASE, "p113-23-api-contract-e2e-"),
      );
      const parentRoot = join(fixtureRoot, "parent");
      const candidateRoot = join(fixtureRoot, "candidate");
      try {
        stageTempCoreRepo(parentRoot);
        stageTempCoreRepo(candidateRoot);

        expect(
          countPublicSourceTs(join(parentRoot, "packages", "core", "src")),
        ).toBe(223);
        expect(
          countPublicSourceTs(join(candidateRoot, "packages", "core", "src")),
        ).toBe(223);

        const result = runP109ApiContractVerifier({
          parentRoot,
          candidateRoot,
        });

        expect(result.schema).toBe(P109_API_CONTRACT_SCHEMA);
        expect(result.passed).toBe(true);
        expect(result.emptyDeclarationDiff).toBe(true);
        expect(result.declarationDiff.empty).toBe(true);
        expect(result.declarationDiff.added).toEqual([]);
        expect(result.declarationDiff.removed).toEqual([]);
        expect(result.declarationDiff.changed).toEqual([]);
        expect(result.declarationDiff.entries).toEqual([]);
        expect(result.runtimeKeysMatch).toBe(true);
        expect(result.runtimeKeyDelta).toEqual({ added: [], removed: [] });
        expect(result.consumerTypecheckPassed).toBe(true);
        expect(result.reasons).toEqual([]);

        expect(result.parentDeclarationCount).toBe(223);
        expect(result.candidateDeclarationCount).toBe(223);
        expect(result.candidateDeclarationCount).toBe(
          result.parentDeclarationCount,
        );

        const internalLeakReasons = result.reasons.filter((reason) =>
          reason.includes("internal"),
        );
        expect(internalLeakReasons).toEqual([]);
        expect(JSON.stringify(result.declarationDiff)).not.toContain(
          "./internal/",
        );

        expect(result.workDirRemoved).toBe(true);
        const verifierWorkDir = dirname(result.parentDeclarationDir);
        expect(verifierWorkDir).toBe(dirname(result.candidateDeclarationDir));
        expect(verifierWorkDir).toContain("cortex-p109-api-contract-");
        expect(existsSync(verifierWorkDir)).toBe(false);
        expect(existsSync(result.parentDeclarationDir)).toBe(false);
        expect(existsSync(result.candidateDeclarationDir)).toBe(false);
      } finally {
        rmSync(fixtureRoot, { recursive: true, force: true });
      }
      expect(existsSync(fixtureRoot)).toBe(false);
    },
    300_000,
  );
});
