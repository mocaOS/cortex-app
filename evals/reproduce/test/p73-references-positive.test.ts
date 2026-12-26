/**
 * Independent positive control for the p73 reference adapter.
 *
 * Builds two distinct git-backed Cortex-shaped reference roots under
 * /tmp/opencode and verifies that:
 *   - both resolve with verified provenance and no cross-root violations,
 *   - their trees, commits, package hashes and tree digests are distinct,
 *   - assertModuleOriginIsolated accepts each root's own core/mcp/cli modules,
 *   - computeReferenceTreeDigest is deterministic and excludes node_modules.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

import {
  P73_REFERENCE_ADAPTER_SCHEMA,
  assertModuleOriginIsolated,
  computeReferenceTreeDigest,
  resolveReferenceRoots,
  type ReferenceKey,
  type ReferenceResolutionAudit,
  type ReferenceRootSpec,
  type ResolvedReferenceEntry,
} from "../src/p73-references.ts";

const TMP_ROOT = "/tmp/opencode";

const createdDirs: string[] = [];

interface RepoFixture {
  key: ReferenceKey;
  variant: string;
  rootDir: string;
  commit: string;
  tree: string;
}

interface ResolvedFixtureSet {
  alpha: RepoFixture;
  beta: RepoFixture;
  live: RepoFixture;
  specs: ReferenceRootSpec[];
  audit: ReferenceResolutionAudit;
}

function makeTempDir(prefix: string): string {
  mkdirSync(TMP_ROOT, { recursive: true });
  const dir = mkdtempSync(join(TMP_ROOT, prefix));
  createdDirs.push(dir);
  return dir;
}

function cleanupTempDirs(): void {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

afterEach(() => {
  cleanupTempDirs();
});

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

function writeFixtureFile(
  rootDir: string,
  relativePath: string,
  content: string,
): void {
  const fullPath = join(rootDir, relativePath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, "utf8");
}

function createFixture(key: ReferenceKey, variant: string): RepoFixture {
  const rootDir = makeTempDir(`p73-ref-pos-${variant}-`);
  const version = variant === "alpha" ? "1.0.0" : variant === "beta" ? "2.0.0" : "3.0.0";
  const label = (part: string): string => `${variant}-${part}`;

  writeFixtureFile(
    rootDir,
    "package.json",
    `${JSON.stringify(
      {
        name: `cortex-p73-reference-${variant}`,
        version,
        private: true,
        type: "module",
        description: `P73 positive control ${variant} reference build`,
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
        name: `@mocaos/cortex-core-${variant}`,
        version,
        type: "module",
        exports: { ".": "./src/index.ts" },
      },
      null,
      2,
    )}\n`,
  );
  writeFixtureFile(
    rootDir,
    "packages/core/src/index.ts",
    [
      `export const p73CoreVariant = ${JSON.stringify(label("core"))} as const;`,
      `export function coreBuildLabel(): string {`,
      `  return ${JSON.stringify(label("core-build"))};`,
      `}`,
      "",
    ].join("\n"),
  );
  writeFixtureFile(
    rootDir,
    "packages/mcp/package.json",
    `${JSON.stringify(
      {
        name: `@mocaos/cortex-mcp-${variant}`,
        version,
        type: "module",
        exports: { ".": "./src/index.ts" },
        bin: { "cortex-mcp": "./src/cli.ts" },
      },
      null,
      2,
    )}\n`,
  );
  writeFixtureFile(
    rootDir,
    "packages/mcp/src/index.ts",
    [
      `export const p73McpVariant = ${JSON.stringify(label("mcp"))} as const;`,
      `export function mcpBuildLabel(): string {`,
      `  return ${JSON.stringify(label("mcp-build"))};`,
      `}`,
      "",
    ].join("\n"),
  );
  writeFixtureFile(
    rootDir,
    "packages/mcp/src/cli.ts",
    `export const p73McpCliVariant = ${JSON.stringify(label("mcp-cli"))} as const;\n`,
  );
  writeFixtureFile(
    rootDir,
    "packages/cli/package.json",
    `${JSON.stringify(
      {
        name: `@mocaos/cortex-${variant}`,
        version,
        type: "module",
        exports: { ".": "./src/index.ts" },
        bin: { cortex: "./src/bin.ts" },
      },
      null,
      2,
    )}\n`,
  );
  writeFixtureFile(
    rootDir,
    "packages/cli/src/index.ts",
    `export const p73CliVariant = ${JSON.stringify(label("cli"))} as const;\n`,
  );
  writeFixtureFile(
    rootDir,
    "packages/cli/src/bin.ts",
    [
      "#!/usr/bin/env bun",
      `export const p73CliBinVariant = ${JSON.stringify(label("cli-bin"))} as const;`,
      `export function cliBuildLabel(): string {`,
      `  return ${JSON.stringify(label("cli-build"))};`,
      `}`,
      "",
    ].join("\n"),
  );
  writeFixtureFile(rootDir, ".gitignore", "node_modules/\n");

  runGit(rootDir, ["init", "-q"]);
  runGit(rootDir, ["config", "user.name", `p73-${variant}`]);
  runGit(rootDir, ["config", "user.email", `p73-${variant}@example.test`]);
  runGit(rootDir, ["config", "commit.gpgSign", "false"]);
  runGit(rootDir, ["config", "core.hooksPath", "/dev/null"]);
  runGit(rootDir, ["add", "-A"]);
  runGit(rootDir, ["commit", "-q", "-m", `P73 positive control ${variant}`]);

  return {
    key,
    variant,
    rootDir,
    commit: runGit(rootDir, ["rev-parse", "HEAD"]),
    tree: runGit(rootDir, ["rev-parse", "HEAD^{tree}"]),
  };
}

function setupResolvedReferences(): ResolvedFixtureSet {
  const alpha = createFixture("B0", "alpha");
  const beta = createFixture("B1", "beta");
  const live = createFixture("S0", "live");
  const specs: ReferenceRootSpec[] = [
    {
      key: alpha.key,
      rootDir: alpha.rootDir,
      expectedTree: alpha.tree,
      expectedCommit: alpha.commit,
    },
    {
      key: beta.key,
      rootDir: beta.rootDir,
      expectedTree: beta.tree,
      expectedCommit: beta.commit,
    },
  ];
  const audit = resolveReferenceRoots(specs, {
    liveWorkspaceRoot: live.rootDir,
    disallowLiveImport: true,
  });
  return { alpha, beta, live, specs, audit };
}

function requireEntry(
  audit: ReferenceResolutionAudit,
  key: ReferenceKey,
): ResolvedReferenceEntry {
  const entry = audit.references[key];
  expect(entry).toBeDefined();
  return entry as ResolvedReferenceEntry;
}

function expectEntryOwnsFixture(
  entry: ResolvedReferenceEntry,
  fixture: RepoFixture,
): void {
  expect(entry.key).toBe(fixture.key);
  expect(realpathSync(entry.rootDir)).toBe(realpathSync(fixture.rootDir));
  expect(realpathSync(entry.resolvedRootDir)).toBe(realpathSync(fixture.rootDir));
  expect(entry.commit).toBe(fixture.commit);
  expect(entry.tree).toBe(fixture.tree);
  expect(entry.dirty).toBe(false);
  expect(entry.originVerified).toBe(true);
  expect(entry.packageJsonSha256).toMatch(/^[0-9a-fA-F]{64}$/);
  expect(entry.coreEntryPath).toBe(
    join(fixture.rootDir, "packages/core/src/index.ts"),
  );
  expect(entry.mcpEntryPath).toBe(
    join(fixture.rootDir, "packages/mcp/src/index.ts"),
  );
  expect(entry.cliEntryPath).toBe(
    join(fixture.rootDir, "packages/cli/src/bin.ts"),
  );
}

describe("p73 references positive control", () => {
  test("resolves two distinct reference builds with verified origins and zero cross-root violations", () => {
    const { alpha, beta, live, audit } = setupResolvedReferences();

    expect(P73_REFERENCE_ADAPTER_SCHEMA).toBe("cortex/p73-references@1");
    expect(audit.schema).toBe(P73_REFERENCE_ADAPTER_SCHEMA);
    expect(resolve(audit.liveWorkspaceRoot)).toBe(resolve(live.rootDir));
    expect(audit.ok).toBe(true);
    expect(audit.crossRootViolations).toEqual([]);

    const entryA = requireEntry(audit, alpha.key);
    const entryB = requireEntry(audit, beta.key);
    expectEntryOwnsFixture(entryA, alpha);
    expectEntryOwnsFixture(entryB, beta);

    expect(realpathSync(entryA.resolvedRootDir)).not.toBe(
      realpathSync(entryB.resolvedRootDir),
    );
    expect(entryA.tree).not.toBe(entryB.tree);
    expect(entryA.commit).not.toBe(entryB.commit);
    expect(entryA.packageJsonSha256).not.toBe(entryB.packageJsonSha256);
    expect(entryA.coreEntryPath).not.toBe(entryB.coreEntryPath);
    expect(entryA.mcpEntryPath).not.toBe(entryB.mcpEntryPath);
    expect(entryA.cliEntryPath).not.toBe(entryB.cliEntryPath);
    expect(entryA.coreEntryPath.startsWith(`${alpha.rootDir}/`)).toBe(true);
    expect(entryB.coreEntryPath.startsWith(`${beta.rootDir}/`)).toBe(true);
  });

  test("assertModuleOriginIsolated passes for each root's own core, mcp and cli modules", () => {
    const { alpha, beta, live, audit } = setupResolvedReferences();
    const entryA = requireEntry(audit, alpha.key);
    const entryB = requireEntry(audit, beta.key);

    const expectOwnModulesIsolated = (
      entry: ResolvedReferenceEntry,
      fixture: RepoFixture,
      forbiddenRoots: readonly string[],
    ): void => {
      const modulePaths: readonly string[] = [
        entry.coreEntryPath,
        entry.mcpEntryPath,
        entry.cliEntryPath,
      ];
      for (const modulePath of modulePaths) {
        expect(modulePath.startsWith(`${fixture.rootDir}/`)).toBe(true);
        const verdict = assertModuleOriginIsolated(modulePath, fixture.rootDir, {
          forbiddenRoots,
        });
        expect(verdict.ok).toBe(true);
        expect(verdict.code).toBeUndefined();
        expect(realpathSync(verdict.resolvedPath)).toBe(realpathSync(modulePath));
      }
    };

    expectOwnModulesIsolated(entryA, alpha, [beta.rootDir, live.rootDir]);
    expectOwnModulesIsolated(entryB, beta, [alpha.rootDir, live.rootDir]);
  });

  test("computeReferenceTreeDigest is deterministic, distinct across roots and excludes node_modules", () => {
    const alpha = createFixture("B0", "alpha");
    const beta = createFixture("B1", "beta");

    const alphaFirst = computeReferenceTreeDigest(alpha.rootDir, {
      exclude: ["node_modules"],
    });
    const alphaSecond = computeReferenceTreeDigest(alpha.rootDir, {
      exclude: ["node_modules"],
    });
    const betaFirst = computeReferenceTreeDigest(beta.rootDir, {
      exclude: ["node_modules"],
    });

    expect(alphaFirst.treeDigest).toMatch(/^[0-9a-fA-F]{64}$/);
    expect(alphaFirst.fileCount).toBeGreaterThanOrEqual(4);
    expect(alphaSecond).toEqual(alphaFirst);
    expect(alphaFirst.treeDigest).not.toBe(betaFirst.treeDigest);

    const alphaDefaultFirst = computeReferenceTreeDigest(alpha.rootDir);
    const alphaDefaultSecond = computeReferenceTreeDigest(alpha.rootDir);
    expect(alphaDefaultSecond).toEqual(alphaDefaultFirst);

    writeFixtureFile(
      alpha.rootDir,
      "node_modules/p73-temp-dependency/index.js",
      "export const ignored = 'node-modules-must-not-affect-digest';\n",
    );
    writeFixtureFile(
      alpha.rootDir,
      "node_modules/p73-temp-dependency/nested/deep.js",
      "export const nestedIgnored = true;\n",
    );

    const alphaWithNodeModules = computeReferenceTreeDigest(alpha.rootDir, {
      exclude: ["node_modules"],
    });
    expect(alphaWithNodeModules.treeDigest).toBe(alphaFirst.treeDigest);
    expect(alphaWithNodeModules.fileCount).toBe(alphaFirst.fileCount);
  });
});
