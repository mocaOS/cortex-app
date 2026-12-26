/**
 * Independent negative/failure controls for the p73 reference adapter.
 *
 * These tests construct disposable git-backed Cortex-shaped roots under
 * /tmp/opencode and verify that the adapter rejects:
 *   1. a candidate C aliased onto B0 or the live workspace root,
 *   2. an expectedTree that does not match the root's actual tree,
 *   3. a candidate module path whose symlink escapes into a forbidden
 *      live checkout or baseline root.
 */

import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { describe, expect, test } from "bun:test";

import {
  assertModuleOriginIsolated,
  resolveReferenceRoots,
  type ReferenceRootSpec,
} from "../src/p73-references.ts";

const TMP_ROOT = "/tmp/opencode";

interface FixtureRoot {
  rootDir: string;
  commit: string;
  tree: string;
}

function withTempRoot<T>(prefix: string, fn: (baseDir: string) => T): T {
  mkdirSync(TMP_ROOT, { recursive: true });
  const baseDir = mkdtempSync(join(TMP_ROOT, prefix));
  try {
    return fn(baseDir);
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
}

function writeFixtureFile(rootDir: string, relativePath: string, content: string): void {
  const fullPath = join(rootDir, relativePath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, "utf8");
}

function runGit(cwd: string, args: readonly string[]): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed (${String(result.status)}): ${result.stderr}`,
    );
  }
  return result.stdout.trim();
}

function createCortexFixture(rootDir: string): FixtureRoot {
  mkdirSync(rootDir, { recursive: true });
  writeFixtureFile(
    rootDir,
    "package.json",
    `${JSON.stringify(
      {
        name: "cortex-v2",
        version: "2.2.0",
        private: true,
        type: "module",
        workspaces: ["packages/*"],
      },
      null,
      2,
    )}\n`,
  );
  writeFixtureFile(
    rootDir,
    "packages/core/package.json",
    `${JSON.stringify(
      {
        name: "@mocaos/cortex-core",
        version: "2.2.0",
        type: "module",
        exports: { ".": "./src/index.ts" },
      },
      null,
      2,
    )}\n`,
  );
  writeFixtureFile(rootDir, "packages/core/src/index.ts", "export const core = true;\n");
  writeFixtureFile(
    rootDir,
    "packages/mcp/package.json",
    `${JSON.stringify(
      {
        name: "@mocaos/cortex-mcp",
        version: "2.2.0",
        type: "module",
        exports: { ".": "./src/index.ts" },
        bin: { "cortex-mcp": "./src/cli.ts" },
      },
      null,
      2,
    )}\n`,
  );
  writeFixtureFile(rootDir, "packages/mcp/src/index.ts", "export const mcp = true;\n");
  writeFixtureFile(rootDir, "packages/mcp/src/cli.ts", "export const mcpCli = true;\n");
  writeFixtureFile(
    rootDir,
    "packages/cli/package.json",
    `${JSON.stringify(
      {
        name: "@mocaos/cortex",
        version: "2.2.0",
        type: "module",
        exports: { ".": "./src/index.ts" },
        bin: { cortex: "./src/bin.ts" },
      },
      null,
      2,
    )}\n`,
  );
  writeFixtureFile(rootDir, "packages/cli/src/index.ts", "export const cli = true;\n");
  writeFixtureFile(rootDir, "packages/cli/src/bin.ts", "export const cliBin = true;\n");

  runGit(rootDir, ["init", "-q"]);
  runGit(rootDir, ["config", "user.name", "p73-negative"]);
  runGit(rootDir, ["config", "user.email", "p73-negative@example.test"]);
  runGit(rootDir, ["config", "commit.gpgSign", "false"]);
  runGit(rootDir, ["config", "core.hooksPath", "/dev/null"]);
  runGit(rootDir, ["add", "-A"]);
  runGit(rootDir, ["commit", "-q", "-m", "fixture snapshot"]);

  return {
    rootDir,
    commit: runGit(rootDir, ["rev-parse", "HEAD"]),
    tree: runGit(rootDir, ["rev-parse", "HEAD^{tree}"]),
  };
}

describe("p73 references negative controls", () => {
  test("rejects candidate C pointed at the same root as B0", () => {
    withTempRoot("p73-ref-neg-b0-", (baseDir) => {
      const b0 = createCortexFixture(join(baseDir, "b0"));
      const live = createCortexFixture(join(baseDir, "live"));
      const specs: ReferenceRootSpec[] = [
        { key: "B0", rootDir: b0.rootDir, expectedTree: b0.tree },
        { key: "C", rootDir: b0.rootDir, expectedTree: b0.tree },
      ];

      const audit = resolveReferenceRoots(specs, {
        liveWorkspaceRoot: live.rootDir,
        disallowLiveImport: true,
      });

      expect(audit.ok).toBe(false);
      expect(audit.crossRootViolations.length).toBeGreaterThan(0);
    });
  });

  test("rejects candidate C pointed at the live workspace root when live import is disallowed", () => {
    withTempRoot("p73-ref-neg-live-", (baseDir) => {
      const b0 = createCortexFixture(join(baseDir, "b0"));
      const live = createCortexFixture(join(baseDir, "live"));
      const specs: ReferenceRootSpec[] = [
        { key: "B0", rootDir: b0.rootDir, expectedTree: b0.tree },
        { key: "C", rootDir: live.rootDir, expectedTree: live.tree },
      ];

      const audit = resolveReferenceRoots(specs, {
        liveWorkspaceRoot: live.rootDir,
        disallowLiveImport: true,
      });

      expect(audit.ok).toBe(false);
      expect(audit.crossRootViolations.length).toBeGreaterThan(0);
    });
  });

  test("fails when expectedTree does not match the actual root tree", () => {
    withTempRoot("p73-ref-neg-tree-", (baseDir) => {
      const b0 = createCortexFixture(join(baseDir, "b0"));
      const live = createCortexFixture(join(baseDir, "live"));
      const wrongTree = b0.tree.startsWith("0")
        ? `1${b0.tree.slice(1)}`
        : `0${b0.tree.slice(1)}`;
      expect(wrongTree).not.toBe(b0.tree);

      const audit = resolveReferenceRoots(
        [{ key: "B0", rootDir: b0.rootDir, expectedTree: wrongTree }],
        { liveWorkspaceRoot: live.rootDir, disallowLiveImport: true },
      );

      expect(audit.ok).toBe(false);
    });
  });

  test("rejects a symlink inside the candidate root that escapes into the forbidden live checkout", () => {
    withTempRoot("p73-ref-neg-link-live-", (baseDir) => {
      const live = createCortexFixture(join(baseDir, "live"));
      const candidateDir = join(baseDir, "candidate");
      mkdirSync(join(candidateDir, "packages/core/src"), { recursive: true });
      writeFixtureFile(candidateDir, "packages/core/src/index.ts", "export const own = true;\n");
      const escapedModule = join(candidateDir, "escaped-live.ts");
      symlinkSync(join(live.rootDir, "packages/core/src/index.ts"), escapedModule, "file");

      const result = assertModuleOriginIsolated(escapedModule, candidateDir, {
        forbiddenRoots: [live.rootDir],
      });

      expect(result.ok).toBe(false);
    });
  });

  test("rejects a symlinked directory inside the candidate root that escapes into the forbidden baseline root", () => {
    withTempRoot("p73-ref-neg-link-b0-", (baseDir) => {
      const b0 = createCortexFixture(join(baseDir, "b0"));
      const candidateDir = join(baseDir, "candidate");
      writeFixtureFile(candidateDir, "packages/core/src/index.ts", "export const own = true;\n");
      const escapedDir = join(candidateDir, "escape-to-baseline");
      symlinkSync(join(b0.rootDir, "packages/core/src"), escapedDir, "dir");

      const result = assertModuleOriginIsolated(
        join(escapedDir, "index.ts"),
        candidateDir,
        { forbiddenRoots: [b0.rootDir] },
      );

      expect(result.ok).toBe(false);
    });
  });
});
