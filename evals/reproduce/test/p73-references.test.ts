/**
 * Unit controls for the P73 reference-root resolver and origin trace.
 *
 * Every fixture is a disposable temp directory; git repositories are created
 * locally with fixed author/committer identities. Zero network and zero writes
 * outside temp roots.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  P73_REFERENCE_ADAPTER_SCHEMA,
  assertModuleOriginIsolated,
  computeReferenceTreeDigest,
  resolveReferenceRoots,
  type ReferenceKey,
} from "../src/p73-references.ts";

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

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function git(root: string, args: string[]): string {
  const result = spawnSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Cortex Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Cortex Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed in ${root}: ${result.stderr}`,
    );
  }
  return (result.stdout ?? "").trim();
}

function commitAll(root: string, message: string): void {
  git(root, ["add", "-A"]);
  git(root, [
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-q",
    "--no-gpg-sign",
    "-m",
    message,
  ]);
}

function initGitRepo(root: string, message = "seed"): void {
  git(root, ["init", "-q"]);
  commitAll(root, message);
}

function seedBuildFiles(root: string, name: string): void {
  mkdirSync(root, { recursive: true });
  writeFile(
    join(root, "package.json"),
    `${JSON.stringify(
      {
        name: `cortex-${name}`,
        version: "2.2.0",
        private: true,
        type: "module",
      },
      null,
      2,
    )}\n`,
  );
  writeFile(join(root, ".gitignore"), "node_modules\n");
  writeFile(
    join(root, "packages/core/src/index.ts"),
    `export const build = ${JSON.stringify(name)};\nexport const surface = "core";\n`,
  );
  writeFile(
    join(root, "packages/mcp/src/index.ts"),
    `export const build = ${JSON.stringify(name)};\nexport const surface = "mcp-index";\n`,
  );
  writeFile(
    join(root, "packages/mcp/src/cli.ts"),
    `export const build = ${JSON.stringify(name)};\nexport const surface = "mcp";\n`,
  );
  writeFile(
    join(root, "packages/cli/src/bin.ts"),
    `export const build = ${JSON.stringify(name)};\nexport const surface = "cli";\n`,
  );
  writeFile(join(root, "marker.txt"), `build:${name}\n`);
}

/** Creates a standard reference fixture root with a committed git snapshot. */
function makeBuild(name: string, options: { git?: boolean } = {}): string {
  const root = join(tempDir(`p73-ref-${name}-`), "repo");
  seedBuildFiles(root, name);
  if (options.git !== false) initGitRepo(root, `seed ${name}`);
  return root;
}

function makeEmptyDir(prefix: string): string {
  return tempDir(prefix);
}

function relativeToCwd(path: string): string {
  return relative(process.cwd(), path);
}

/* ------------------------------------------------------------------ schema */

describe("p73 reference adapter schema", () => {
  test("exposes the versioned schema constant", () => {
    expect(P73_REFERENCE_ADAPTER_SCHEMA).toBe("cortex/p73-references@1");
  });
});

/* -------------------------------------------------------- tree digesting */

describe("computeReferenceTreeDigest", () => {
  test("is deterministic and skips default directory basenames", () => {
    const root = join(tempDir("p73-tree-"), "root");
    writeFile(join(root, "a.txt"), "alpha\n");
    writeFile(join(root, "dir/b.txt"), "beta\n");
    writeFile(join(root, ".cortex/checkpoint.md"), "checkpoint\n");
    writeFile(join(root, "node_modules/pkg/index.js"), "module\n");
    writeFile(join(root, ".git/HEAD"), "ref: refs/heads/main\n");
    writeFile(join(root, ".cortex/runs/run.json"), "run\n");
    writeFile(join(root, "dist/out.js"), "dist\n");
    writeFile(join(root, "build/out.js"), "build\n");
    writeFile(join(root, "tmp/scratch.txt"), "tmp\n");
    writeFile(join(root, ".cache/cached"), "cache\n");
    writeFile(join(root, "nested/__pycache__/m.pyc"), "pyc\n");
    writeFile(join(root, "nested/tmp"), "file named tmp\n");
    writeFile(join(root, "nested/dist"), "file named dist\n");

    const first = computeReferenceTreeDigest(root);
    const second = computeReferenceTreeDigest(root);
    expect(first).toEqual(second);
    expect(first.treeDigest).toMatch(/^[0-9a-f]{64}$/u);
    expect(first.fileCount).toBe(2);

    // Excluded mutations must not move the digest.
    writeFile(join(root, "node_modules/pkg/index.js"), "module changed\n");
    writeFile(join(root, ".git/HEAD"), "ref: refs/heads/other\n");
    writeFile(join(root, ".cortex/checkpoint.md"), "checkpoint changed\n");
    writeFile(join(root, ".cortex/runs/run.json"), "run changed\n");
    writeFile(join(root, "dist/out.js"), "dist changed\n");
    writeFile(join(root, "nested/tmp"), "tmp file changed\n");
    expect(computeReferenceTreeDigest(root)).toEqual(first);
  });

  test("changes when included content, names or membership change", () => {
    const root = join(tempDir("p73-tree-change-"), "root");
    writeFile(join(root, "a.txt"), "alpha\n");
    writeFile(join(root, "dir/b.txt"), "beta\n");
    const base = computeReferenceTreeDigest(root);

    writeFile(join(root, "dir/b.txt"), "beta changed\n");
    const contentChanged = computeReferenceTreeDigest(root);
    expect(contentChanged.treeDigest).not.toBe(base.treeDigest);
    expect(contentChanged.fileCount).toBe(base.fileCount);

    writeFile(join(root, "dir/c.txt"), "gamma\n");
    const added = computeReferenceTreeDigest(root);
    expect(added.treeDigest).not.toBe(contentChanged.treeDigest);
    expect(added.fileCount).toBe(3);

    renameSync(join(root, "dir/c.txt"), join(root, "dir/d.txt"));
    const renamed = computeReferenceTreeDigest(root);
    expect(renamed.treeDigest).not.toBe(added.treeDigest);
    expect(renamed.fileCount).toBe(3);

    rmSync(join(root, "a.txt"));
    const removed = computeReferenceTreeDigest(root);
    expect(removed.treeDigest).not.toBe(renamed.treeDigest);
    expect(removed.fileCount).toBe(2);
  });

  test("creation order and mount path do not affect the digest", () => {
    const left = join(tempDir("p73-order-left-"), "root");
    writeFile(join(left, "z.txt"), "z\n");
    writeFile(join(left, "a.txt"), "a\n");
    writeFile(join(left, "m/n.txt"), "n\n");

    const right = join(tempDir("p73-order-right-"), "root");
    writeFile(join(right, "a.txt"), "a\n");
    writeFile(join(right, "m/n.txt"), "n\n");
    writeFile(join(right, "z.txt"), "z\n");

    const leftDigest = computeReferenceTreeDigest(left);
    expect(leftDigest).toEqual(computeReferenceTreeDigest(right));

    const linked = join(tempDir("p73-order-link-"), "root-link");
    symlinkSync(left, linked, "dir");
    expect(computeReferenceTreeDigest(linked)).toEqual(leftDigest);
  });

  test("supports additive custom exclusions with normalized paths", () => {
    const root = join(tempDir("p73-tree-exclude-"), "root");
    writeFile(join(root, "keep.txt"), "keep\n");
    writeFile(join(root, "skip.txt"), "skip\n");
    writeFile(join(root, "custom-dir/ignored.txt"), "ignored\n");
    writeFile(join(root, "nested/excluded.txt"), "excluded\n");
    writeFile(join(root, "nested/keep.txt"), "nested keep\n");
    writeFile(join(root, "node_modules/x.js"), "x\n");

    expect(computeReferenceTreeDigest(root).fileCount).toBe(5);
    const excluded = computeReferenceTreeDigest(root, {
      exclude: ["skip.txt", "custom-dir/", "nested/excluded.txt"],
    });
    expect(excluded.fileCount).toBe(2);
    expect(excluded.treeDigest).toMatch(/^[0-9a-f]{64}$/u);

    writeFile(join(root, "skip.txt"), "skip changed\n");
    writeFile(join(root, "custom-dir/ignored.txt"), "ignored changed\n");
    writeFile(join(root, "nested/excluded.txt"), "excluded changed\n");
    expect(
      computeReferenceTreeDigest(root, {
        exclude: ["skip.txt", "custom-dir/", "nested/excluded.txt"],
      }),
    ).toEqual(excluded);

    writeFile(join(root, "nested/keep.txt"), "nested keep changed\n");
    expect(
      computeReferenceTreeDigest(root, {
        exclude: ["skip.txt", "custom-dir/", "nested/excluded.txt"],
      }).treeDigest,
    ).not.toBe(excluded.treeDigest);

    // Absolute (inside root) and escaping exclusions normalize predictably.
    const absoluteExcluded = computeReferenceTreeDigest(root, {
      exclude: [
        join(root, "skip.txt"),
        "custom-dir/",
        "nested/excluded.txt",
        "../outside",
        "../escape",
      ],
    });
    expect(absoluteExcluded.fileCount).toBe(2);
  });

  test("hashes symlink targets without following them", () => {
    const root = join(tempDir("p73-tree-link-"), "root");
    writeFile(join(root, "a.txt"), "alpha\n");
    writeFile(join(root, "b.txt"), "beta\n");
    const withoutLink = computeReferenceTreeDigest(root);

    symlinkSync("a.txt", join(root, "link.txt"));
    const withLink = computeReferenceTreeDigest(root);
    expect(withLink.fileCount).toBe(withoutLink.fileCount + 1);
    expect(withLink.treeDigest).not.toBe(withoutLink.treeDigest);

    unlinkSync(join(root, "link.txt"));
    symlinkSync("b.txt", join(root, "link.txt"));
    const retargeted = computeReferenceTreeDigest(root);
    expect(retargeted.treeDigest).not.toBe(withLink.treeDigest);
    expect(retargeted.fileCount).toBe(withLink.fileCount);

    symlinkSync("missing-target", join(root, "broken.txt"));
    const broken = computeReferenceTreeDigest(root);
    expect(broken.fileCount).toBe(retargeted.fileCount + 1);
    expect(broken.treeDigest).not.toBe(retargeted.treeDigest);
  });

  test("empty tree hashes the empty stream and ignores special files", () => {
    const root = join(tempDir("p73-tree-empty-"), "root");
    mkdirSync(root, { recursive: true });
    const emptyDigest = createHash("sha256").digest("hex");
    expect(computeReferenceTreeDigest(root)).toEqual({
      treeDigest: emptyDigest,
      fileCount: 0,
    });
  });

  test("throws for missing or non-directory roots", () => {
    const base = tempDir("p73-tree-missing-");
    expect(() =>
      computeReferenceTreeDigest(join(base, "does-not-exist")),
    ).toThrow();
    const filePath = join(base, "file.txt");
    writeFile(filePath, "x\n");
    expect(() => computeReferenceTreeDigest(filePath)).toThrow();
    expect(() => computeReferenceTreeDigest("")).toThrow();
  });
});

/* ---------------------------------------------------------- origin checks */

describe("assertModuleOriginIsolated", () => {
  test("accepts a module inside the expected root (absolute or cwd-relative)", () => {
    const base = tempDir("p73-origin-inside-");
    const root = join(base, "root");
    const modulePath = join(root, "src/mod.ts");
    writeFile(modulePath, "export const ok = true;\n");

    const absolute = assertModuleOriginIsolated(modulePath, root);
    expect(absolute.ok).toBe(true);
    expect(absolute.resolvedPath).toBe(realpathSync(modulePath));
    expect(absolute.code).toBeUndefined();

    const relativeResult = assertModuleOriginIsolated(
      relativeToCwd(modulePath),
      root,
    );
    expect(relativeResult.ok).toBe(true);
    expect(relativeResult.resolvedPath).toBe(realpathSync(modulePath));

    // A symlink that stays inside the same root is accepted and canonicalized.
    const real = join(root, "src/real.ts");
    writeFile(real, "export const real = true;\n");
    symlinkSync(real, join(root, "src/link.ts"));
    const linked = assertModuleOriginIsolated(
      join(root, "src/link.ts"),
      root,
    );
    expect(linked.ok).toBe(true);
    expect(linked.resolvedPath).toBe(realpathSync(real));
  });

  test("rejects modules outside the expected root, including prefix traps", () => {
    const base = tempDir("p73-origin-outside-");
    const root = join(base, "root");
    const other = join(base, "root-other");
    const modulePath = join(other, "mod.ts");
    mkdirSync(root, { recursive: true });
    writeFile(modulePath, "export const other = true;\n");

    const outside = assertModuleOriginIsolated(modulePath, root);
    expect(outside.ok).toBe(false);
    expect(outside.resolvedPath).toBe(realpathSync(modulePath));
    expect(outside.code).toBe("module_outside_expected_root");
    expect(outside.detail ?? "").toContain(root);
  });

  test("rejects symlink escapes even when the lexical path is inside", () => {
    const base = tempDir("p73-origin-symlink-");
    const root = join(base, "root");
    const external = join(base, "external/mod.ts");
    writeFile(external, "export const escaped = true;\n");
    mkdirSync(join(root, "src"), { recursive: true });
    symlinkSync(external, join(root, "src/escape.ts"));

    const result = assertModuleOriginIsolated(
      join(root, "src/escape.ts"),
      root,
    );
    expect(result.ok).toBe(false);
    expect(result.resolvedPath).toBe(realpathSync(external));
    expect(result.code).toBe("module_outside_expected_root");
  });

  test("reports missing modules before expected-root and forbidden failures", () => {
    const base = tempDir("p73-origin-missing-");
    const root = join(base, "root");
    mkdirSync(root, { recursive: true });

    const missingModule = assertModuleOriginIsolated(
      join(root, "src/nope.ts"),
      root,
    );
    expect(missingModule.ok).toBe(false);
    expect(missingModule.code).toBe("module_not_found");
    expect(missingModule.resolvedPath).toBe(resolve(root, "src/nope.ts"));

    const brokenLink = join(root, "broken.ts");
    symlinkSync(join(root, "missing-target.ts"), brokenLink);
    const broken = assertModuleOriginIsolated(brokenLink, root);
    expect(broken.ok).toBe(false);
    expect(broken.code).toBe("module_not_found");
    expect(broken.resolvedPath).toBe(resolve(brokenLink));

    const external = join(base, "external.ts");
    writeFile(external, "export const x = 1;\n");
    const missingRoot = assertModuleOriginIsolated(
      external,
      join(base, "missing-root"),
      { forbiddenRoots: [base] },
    );
    // expected_root_missing takes precedence over forbidden/outside.
    expect(missingRoot.ok).toBe(false);
    expect(missingRoot.code).toBe("expected_root_missing");
    expect(missingRoot.resolvedPath).toBe(realpathSync(external));
  });

  test("enforces forbidden roots before expected-root containment", () => {
    const base = tempDir("p73-origin-forbidden-");
    const root = join(base, "root");
    const live = join(root, "live");
    writeFile(join(root, "src/mod.ts"), "export const ok = true;\n");
    writeFile(join(live, "mod.ts"), "export const live = true;\n");

    const insideForbidden = assertModuleOriginIsolated(
      join(live, "mod.ts"),
      root,
      { forbiddenRoots: [live] },
    );
    expect(insideForbidden.ok).toBe(false);
    expect(insideForbidden.code).toBe("module_in_forbidden_root");
    expect(insideForbidden.detail ?? "").toContain(live);

    const allowed = assertModuleOriginIsolated(
      join(root, "src/mod.ts"),
      root,
      { forbiddenRoots: [live] },
    );
    expect(allowed.ok).toBe(true);

    const otherRoot = join(base, "other-root");
    mkdirSync(otherRoot, { recursive: true });
    const forbiddenAndOutside = assertModuleOriginIsolated(
      join(live, "mod.ts"),
      otherRoot,
      { forbiddenRoots: [otherRoot, live, live, join(base, "absent")] },
    );
    expect(forbiddenAndOutside.ok).toBe(false);
    expect(forbiddenAndOutside.code).toBe("module_in_forbidden_root");
    expect(forbiddenAndOutside.detail ?? "").toContain(live);

    const equalForbidden = assertModuleOriginIsolated(
      join(root, "src/mod.ts"),
      root,
      { forbiddenRoots: [root] },
    );
    expect(equalForbidden.ok).toBe(false);
    expect(equalForbidden.code).toBe("module_in_forbidden_root");

    const outside = assertModuleOriginIsolated(
      join(base, "external.ts"),
      root,
      { forbiddenRoots: [live] },
    );
    // Missing module wins over outside-expected-root.
    expect(outside.ok).toBe(false);
    expect(outside.code).toBe("module_not_found");

    const outsideExisting = join(base, "external-existing.ts");
    writeFile(outsideExisting, "export const y = 1;\n");
    const outsideResult = assertModuleOriginIsolated(outsideExisting, root, {
      forbiddenRoots: [live],
    });
    expect(outsideResult.ok).toBe(false);
    expect(outsideResult.code).toBe("module_outside_expected_root");
  });

  test("canonicalizes forbidden root symlinks", () => {
    const base = tempDir("p73-origin-forbidden-link-");
    const root = join(base, "root");
    const actualLive = join(base, "actual-live");
    writeFile(join(actualLive, "mod.ts"), "export const live = true;\n");
    mkdirSync(join(root, "live"), { recursive: true });
    symlinkSync(actualLive, join(root, "live-link"));

    const result = assertModuleOriginIsolated(
      join(actualLive, "mod.ts"),
      root,
      { forbiddenRoots: [join(root, "live-link")] },
    );
    expect(result.ok).toBe(false);
    expect(result.code).toBe("module_in_forbidden_root");
  });
});

/* -------------------------------------------------------- root resolution */

describe("resolveReferenceRoots", () => {
  test("resolves distinct git builds through their own fixed entries", () => {
    const b0 = makeBuild("b0");
    const b1 = makeBuild("b1");
    const live = makeEmptyDir("p73-live-");

    const b0Commit = git(b0, ["rev-parse", "HEAD"]);
    const b0Tree = git(b0, ["rev-parse", "HEAD^{tree}"]);
    const b1Commit = git(b1, ["rev-parse", "HEAD"]);
    const b1Tree = git(b1, ["rev-parse", "HEAD^{tree}"]);
    expect(b0Tree).not.toBe(b1Tree);

    const audit = resolveReferenceRoots(
      [
        {
          key: "B0",
          rootDir: b0,
          expectedTree: b0Tree,
          expectedCommit: b0Commit,
        },
        {
          key: "B1",
          rootDir: b1,
          expectedTree: b1Tree,
          expectedCommit: b1Commit,
        },
      ],
      { liveWorkspaceRoot: live },
    );

    expect(audit.schema).toBe(P73_REFERENCE_ADAPTER_SCHEMA);
    expect(audit.liveWorkspaceRoot).toBe(realpathSync(live));
    expect(audit.crossRootViolations).toEqual([]);
    expect(audit.ok).toBe(true);
    expect(Object.keys(audit.references)).toEqual(["B0", "B1"]);

    const resolvedB0 = realpathSync(b0);
    const entry = audit.references.B0;
    expect(entry).toBeDefined();
    expect(entry?.key).toBe("B0");
    expect(entry?.rootDir).toBe(resolve(b0));
    expect(entry?.resolvedRootDir).toBe(resolvedB0);
    expect(entry?.commit).toBe(b0Commit);
    expect(entry?.tree).toBe(b0Tree);
    expect(entry?.dirty).toBe(false);
    expect(entry?.packageJsonSha256).toBe(
      sha256File(join(resolvedB0, "package.json")),
    );
    expect(entry?.coreEntryPath).toBe(
      realpathSync(join(resolvedB0, "packages/core/src/index.ts")),
    );
    expect(entry?.mcpEntryPath).toBe(
      realpathSync(join(resolvedB0, "packages/mcp/src/index.ts")),
    );
    expect(entry?.cliEntryPath).toBe(
      realpathSync(join(resolvedB0, "packages/cli/src/bin.ts")),
    );
    expect(entry?.originVerified).toBe(true);

    expect(audit.references.B1?.resolvedRootDir).toBe(realpathSync(b1));
    expect(audit.references.B1?.commit).toBe(b1Commit);
    expect(audit.references.B1?.tree).toBe(b1Tree);
    expect(audit.references.B1?.originVerified).toBe(true);
  });

  test("uses fixed entry paths regardless of package manifest exports and bin", () => {
    const root = join(tempDir("p73-manifest-"), "repo");
    seedBuildFiles(root, "manifest");
    writeFile(
      join(root, "packages/core/package.json"),
      `${JSON.stringify({
        name: "@mocaos/cortex-core",
        exports: { ".": { import: "./lib/core.ts" } },
      })}\n`,
    );
    writeFile(
      join(root, "packages/mcp/package.json"),
      `${JSON.stringify({
        name: "@mocaos/cortex-mcp",
        exports: "./lib/mcp.ts",
        bin: { "cortex-mcp": "./lib/mcp-cli.ts" },
      })}\n`,
    );
    writeFile(
      join(root, "packages/cli/package.json"),
      `${JSON.stringify({
        name: "@mocaos/cortex",
        bin: { cortex: "./lib/cli.ts" },
      })}\n`,
    );
    writeFile(join(root, "packages/core/lib/core.ts"), "export {};\n");
    writeFile(join(root, "packages/mcp/lib/mcp.ts"), "export {};\n");
    writeFile(join(root, "packages/mcp/lib/mcp-cli.ts"), "export {};\n");
    writeFile(join(root, "packages/cli/lib/cli.ts"), "export {};\n");
    initGitRepo(root, "manifest seed");
    const live = makeEmptyDir("p73-live-");

    const audit = resolveReferenceRoots([{ key: "S0", rootDir: root }], {
      liveWorkspaceRoot: live,
    });
    expect(audit.ok).toBe(true);
    const resolvedRoot = realpathSync(root);
    expect(audit.references.S0?.coreEntryPath).toBe(
      realpathSync(join(resolvedRoot, "packages/core/src/index.ts")),
    );
    expect(audit.references.S0?.mcpEntryPath).toBe(
      realpathSync(join(resolvedRoot, "packages/mcp/src/index.ts")),
    );
    expect(audit.references.S0?.cliEntryPath).toBe(
      realpathSync(join(resolvedRoot, "packages/cli/src/bin.ts")),
    );
    expect(audit.references.S0?.originVerified).toBe(true);
  });

  test("canonicalizes symlinked root specs and keeps lexical rootDir", () => {
    const build = makeBuild("symlink-root");
    const linkParent = tempDir("p73-root-link-");
    const link = join(linkParent, "root-link");
    symlinkSync(build, link, "dir");
    const live = makeEmptyDir("p73-live-");

    const audit = resolveReferenceRoots([{ key: "B1", rootDir: link }], {
      liveWorkspaceRoot: live,
    });
    expect(audit.ok).toBe(true);
    expect(audit.references.B1?.rootDir).toBe(resolve(link));
    expect(audit.references.B1?.resolvedRootDir).toBe(realpathSync(build));
    expect(audit.references.B1?.coreEntryPath).toBe(
      realpathSync(join(build, "packages/core/src/index.ts")),
    );
    expect(audit.references.B1?.originVerified).toBe(true);
  });

  test("records clean, dirty and unavailable git identity states", () => {
    const build = makeBuild("dirty");
    const live = makeEmptyDir("p73-live-");

    const clean = resolveReferenceRoots([{ key: "S72", rootDir: build }], {
      liveWorkspaceRoot: live,
    });
    expect(clean.ok).toBe(true);
    expect(clean.references.S72?.dirty).toBe(false);
    expect(clean.references.S72?.originVerified).toBe(true);

    const committedTree = git(build, ["rev-parse", "HEAD^{tree}"]);
    writeFile(join(build, "marker.txt"), "dirty change\n");
    const dirtyAudit = resolveReferenceRoots(
      [{ key: "S72", rootDir: build }],
      { liveWorkspaceRoot: live },
    );
    expect(dirtyAudit.ok).toBe(false);
    expect(dirtyAudit.references.S72?.dirty).toBe(true);
    expect(dirtyAudit.references.S72?.tree).toBe(committedTree);
    expect(dirtyAudit.references.S72?.originVerified).toBe(false);
    expect(
      dirtyAudit.crossRootViolations.some(
        (violation) =>
          violation.key === "S72" && violation.code === "dirty_worktree",
      ),
    ).toBe(true);

    commitAll(build, "commit marker change");
    const recommitted = resolveReferenceRoots(
      [{ key: "S72", rootDir: build }],
      { liveWorkspaceRoot: live },
    );
    expect(recommitted.ok).toBe(true);
    expect(recommitted.references.S72?.dirty).toBe(false);

    // Non-ignored untracked files count as dirty; ignored node_modules do not.
    writeFile(join(build, "untracked.txt"), "untracked\n");
    const untrackedAudit = resolveReferenceRoots(
      [{ key: "S72", rootDir: build }],
      { liveWorkspaceRoot: live },
    );
    expect(untrackedAudit.ok).toBe(false);
    expect(untrackedAudit.references.S72?.dirty).toBe(true);
    rmSync(join(build, "untracked.txt"));
    writeFile(join(build, "node_modules/ignored-file.js"), "ignored\n");
    const ignoredAudit = resolveReferenceRoots(
      [{ key: "S72", rootDir: build }],
      { liveWorkspaceRoot: live },
    );
    expect(ignoredAudit.references.S72?.dirty).toBe(false);
    expect(ignoredAudit.ok).toBe(true);
  });

  test("reports git_identity_unavailable for non-repos and nested parent repos", () => {
    const live = makeEmptyDir("p73-live-");

    const plainRoot = makeBuild("no-git", { git: false });
    const plainAudit = resolveReferenceRoots(
      [{ key: "C", rootDir: plainRoot }],
      { liveWorkspaceRoot: live },
    );
    expect(plainAudit.ok).toBe(false);
    expect(plainAudit.references.C?.commit).toBe("");
    expect(plainAudit.references.C?.tree).toBe("");
    expect(plainAudit.references.C?.originVerified).toBe(false);
    expect(
      plainAudit.crossRootViolations.some(
        (violation) =>
          violation.key === "C" &&
          violation.code === "git_identity_unavailable",
      ),
    ).toBe(true);

    // A plain snapshot directory inside an unrelated parent git repo must not
    // inherit the parent's commit/tree identity.
    const parent = join(tempDir("p73-parent-git-"), "parent");
    writeFile(join(parent, "README.md"), "parent\n");
    initGitRepo(parent, "parent seed");
    const child = join(parent, "child");
    seedBuildFiles(child, "child");
    const childAudit = resolveReferenceRoots(
      [{ key: "C", rootDir: child }],
      { liveWorkspaceRoot: live },
    );
    expect(childAudit.ok).toBe(false);
    expect(childAudit.references.C?.commit).toBe("");
    expect(childAudit.references.C?.tree).toBe("");
    expect(childAudit.references.C?.dirty).toBe(false);
    expect(
      childAudit.crossRootViolations.some(
        (violation) =>
          violation.key === "C" &&
          violation.code === "git_identity_unavailable",
      ),
    ).toBe(true);
  });

  test("enforces exact expected commit and tree declarations", () => {
    const build = makeBuild("expected");
    const live = makeEmptyDir("p73-live-");
    const commit = git(build, ["rev-parse", "HEAD"]);
    const tree = git(build, ["rev-parse", "HEAD^{tree}"]);

    const matching = resolveReferenceRoots(
      [
        {
          key: "B0",
          rootDir: build,
          expectedCommit: commit,
          expectedTree: tree,
        },
      ],
      { liveWorkspaceRoot: live },
    );
    expect(matching.ok).toBe(true);

    const wrongTree = resolveReferenceRoots(
      [
        {
          key: "B0",
          rootDir: build,
          expectedCommit: commit,
          expectedTree: "a".repeat(40),
        },
      ],
      { liveWorkspaceRoot: live },
    );
    expect(wrongTree.ok).toBe(false);
    expect(
      wrongTree.crossRootViolations.some(
        (violation) =>
          violation.key === "B0" && violation.code === "tree_mismatch",
      ),
    ).toBe(true);

    const wrongCommit = resolveReferenceRoots(
      [
        {
          key: "B0",
          rootDir: build,
          expectedCommit: "b".repeat(40),
          expectedTree: tree,
        },
      ],
      { liveWorkspaceRoot: live },
    );
    expect(wrongCommit.ok).toBe(false);
    expect(
      wrongCommit.crossRootViolations.some(
        (violation) =>
          violation.key === "B0" && violation.code === "commit_mismatch",
      ),
    ).toBe(true);

    const malformedExpected = resolveReferenceRoots(
      [
        {
          key: "B0",
          rootDir: build,
          expectedCommit: commit.toUpperCase(),
          expectedTree: tree.slice(0, 39),
        },
      ],
      { liveWorkspaceRoot: live },
    );
    expect(malformedExpected.ok).toBe(false);
    expect(
      malformedExpected.crossRootViolations.some(
        (violation) =>
          violation.key === "B0" && violation.code === "commit_mismatch",
      ),
    ).toBe(true);
    expect(
      malformedExpected.crossRootViolations.some(
        (violation) =>
          violation.key === "B0" && violation.code === "tree_mismatch",
      ),
    ).toBe(true);
  });

  test("reports missing roots, manifests and entries", () => {
    const live = makeEmptyDir("p73-live-");
    const missingRoot = join(tempDir("p73-missing-root-"), "absent");
    const missingAudit = resolveReferenceRoots(
      [{ key: "C", rootDir: missingRoot }],
      { liveWorkspaceRoot: live },
    );
    expect(missingAudit.ok).toBe(false);
    expect(missingAudit.references.C).toEqual({
      key: "C",
      rootDir: resolve(missingRoot),
      resolvedRootDir: resolve(missingRoot),
      commit: "",
      tree: "",
      dirty: false,
      packageJsonSha256: "",
      coreEntryPath: "",
      mcpEntryPath: "",
      cliEntryPath: "",
      originVerified: false,
    });
    expect(
      missingAudit.crossRootViolations.some(
        (violation) =>
          violation.key === "C" && violation.code === "root_missing",
      ),
    ).toBe(true);

    const noManifest = makeBuild("no-manifest");
    rmSync(join(noManifest, "package.json"));
    const manifestAudit = resolveReferenceRoots(
      [{ key: "B1", rootDir: noManifest }],
      { liveWorkspaceRoot: live },
    );
    expect(manifestAudit.ok).toBe(false);
    expect(manifestAudit.references.B1?.originVerified).toBe(false);
    expect(
      manifestAudit.crossRootViolations.some(
        (violation) =>
          violation.key === "B1" && violation.code === "missing_package_json",
      ),
    ).toBe(true);
    expect(manifestAudit.references.B1?.packageJsonSha256).toBe("");

    // A symlinked package.json escaping the root is also missing_package_json.
    const packageEscape = makeBuild("package-escape");
    const donor = makeBuild("package-donor");
    rmSync(join(packageEscape, "package.json"));
    symlinkSync(
      join(donor, "package.json"),
      join(packageEscape, "package.json"),
    );
    const packageAudit = resolveReferenceRoots(
      [{ key: "B0", rootDir: packageEscape }],
      { liveWorkspaceRoot: live },
    );
    expect(packageAudit.ok).toBe(false);
    expect(packageAudit.references.B0?.originVerified).toBe(false);
    expect(packageAudit.references.B0?.packageJsonSha256).toBe("");
    expect(
      packageAudit.crossRootViolations.some(
        (violation) =>
          violation.key === "B0" && violation.code === "missing_package_json",
      ),
    ).toBe(true);

    const noEntry = makeBuild("no-entry");
    rmSync(join(noEntry, "packages/mcp/src/index.ts"));
    const entryAudit = resolveReferenceRoots(
      [{ key: "C", rootDir: noEntry }],
      { liveWorkspaceRoot: live },
    );
    expect(entryAudit.ok).toBe(false);
    expect(entryAudit.references.C?.originVerified).toBe(false);
    expect(entryAudit.references.C?.mcpEntryPath).toBe(
      join(realpathSync(noEntry), "packages/mcp/src/index.ts"),
    );
    expect(
      entryAudit.crossRootViolations.some(
        (violation) =>
          violation.key === "C" &&
          violation.code === "missing_entry" &&
          violation.detail.includes("mcp"),
      ),
    ).toBe(true);
  });

  test("rejects duplicate keys, aliases, nested roots and invalid specs", () => {
    const live = makeEmptyDir("p73-live-");
    const first = makeBuild("first");
    const second = makeBuild("second");

    expect(
      resolveReferenceRoots([], { liveWorkspaceRoot: live }),
    ).toEqual({
      schema: P73_REFERENCE_ADAPTER_SCHEMA,
      liveWorkspaceRoot: realpathSync(live),
      references: {},
      crossRootViolations: [],
      ok: true,
    });

    const duplicateKey = resolveReferenceRoots(
      [
        { key: "B0", rootDir: first },
        { key: "B0", rootDir: second },
      ],
      { liveWorkspaceRoot: live },
    );
    expect(duplicateKey.ok).toBe(false);
    expect(duplicateKey.references.B0?.resolvedRootDir).toBe(
      realpathSync(first),
    );
    expect(
      duplicateKey.crossRootViolations.some(
        (violation) =>
          violation.key === "B0" && violation.code === "duplicate_key",
      ),
    ).toBe(true);

    const alias = resolveReferenceRoots(
      [
        { key: "B0", rootDir: first },
        { key: "B1", rootDir: first },
      ],
      { liveWorkspaceRoot: live },
    );
    expect(alias.ok).toBe(false);
    expect(
      alias.crossRootViolations.some(
        (violation) =>
          violation.key === "B0" &&
          violation.code === "duplicate_resolved_root",
      ),
    ).toBe(true);
    expect(
      alias.crossRootViolations.some(
        (violation) =>
          violation.key === "B1" &&
          violation.code === "duplicate_resolved_root",
      ),
    ).toBe(true);
    expect(alias.references.B0?.originVerified).toBe(false);
    expect(alias.references.B1?.originVerified).toBe(false);

    const linkParent = tempDir("p73-alias-link-");
    const aliasLink = join(linkParent, "alias-link");
    symlinkSync(first, aliasLink, "dir");
    const linkedAlias = resolveReferenceRoots(
      [
        { key: "B0", rootDir: first },
        { key: "S72", rootDir: aliasLink },
      ],
      { liveWorkspaceRoot: live },
    );
    expect(linkedAlias.ok).toBe(false);
    expect(linkedAlias.references.B0?.rootDir).toBe(resolve(first));
    expect(linkedAlias.references.S72?.rootDir).toBe(resolve(aliasLink));
    expect(linkedAlias.references.B0?.resolvedRootDir).toBe(
      linkedAlias.references.S72?.resolvedRootDir,
    );
    expect(
      linkedAlias.crossRootViolations.some(
        (violation) =>
          violation.key === "S72" &&
          violation.code === "duplicate_resolved_root",
      ),
    ).toBe(true);

    const outer = join(tempDir("p73-nested-"), "outer");
    seedBuildFiles(outer, "outer");
    initGitRepo(outer, "outer seed");
    const inner = join(outer, "nested", "inner");
    seedBuildFiles(inner, "inner");
    initGitRepo(inner, "inner seed");
    const nested = resolveReferenceRoots(
      [
        { key: "B0", rootDir: outer },
        { key: "S0", rootDir: inner },
      ],
      { liveWorkspaceRoot: live },
    );
    expect(nested.ok).toBe(false);
    expect(
      nested.crossRootViolations.some(
        (violation) =>
          violation.key === "S0" && violation.code === "cross_root_nested",
      ),
    ).toBe(true);
    expect(nested.references.S0?.originVerified).toBe(false);

    const invalidKey = resolveReferenceRoots(
      [{ key: "NOPE" as ReferenceKey, rootDir: first }],
      { liveWorkspaceRoot: live },
    );
    expect(invalidKey.ok).toBe(false);
    expect(
      invalidKey.crossRootViolations.some(
        (violation) => violation.code === "invalid_spec",
      ),
    ).toBe(true);
    expect(invalidKey.references.NOPE?.originVerified).toBe(false);

    const emptyRoot = resolveReferenceRoots(
      [{ key: "B0", rootDir: "" }],
      { liveWorkspaceRoot: live },
    );
    expect(emptyRoot.ok).toBe(false);
    expect(
      emptyRoot.crossRootViolations.some(
        (violation) =>
          violation.key === "B0" && violation.code === "invalid_spec",
      ),
    ).toBe(true);
    expect(emptyRoot.references.B0?.originVerified).toBe(false);
  });

  test("rejects roots inside, equal to or symlinked to the live workspace", () => {
    const live = makeEmptyDir("p73-live-root-");
    const nestedRoot = join(live, "ref");
    seedBuildFiles(nestedRoot, "nested-live");
    initGitRepo(nestedRoot, "nested live");

    const nestedAudit = resolveReferenceRoots(
      [{ key: "S0", rootDir: nestedRoot }],
      { liveWorkspaceRoot: live },
    );
    expect(nestedAudit.ok).toBe(false);
    expect(nestedAudit.references.S0?.originVerified).toBe(false);
    expect(
      nestedAudit.crossRootViolations.some(
        (violation) =>
          violation.key === "S0" &&
          violation.code === "resolves_to_live_workspace",
      ),
    ).toBe(true);
    expect(
      nestedAudit.crossRootViolations.some(
        (violation) =>
          violation.key === "S0" &&
          violation.code === "entry_in_live_workspace",
      ),
    ).toBe(true);

    const allowedAudit = resolveReferenceRoots(
      [{ key: "S0", rootDir: nestedRoot }],
      { liveWorkspaceRoot: live, disallowLiveImport: false },
    );
    expect(allowedAudit.ok).toBe(true);
    expect(allowedAudit.references.S0?.originVerified).toBe(true);

    const equalBuild = makeBuild("equal-live");
    const equalAudit = resolveReferenceRoots(
      [{ key: "S0", rootDir: equalBuild }],
      { liveWorkspaceRoot: equalBuild },
    );
    expect(equalAudit.ok).toBe(false);
    expect(
      equalAudit.crossRootViolations.some(
        (violation) =>
          violation.key === "S0" &&
          violation.code === "resolves_to_live_workspace",
      ),
    ).toBe(true);

    const equalAllowed = resolveReferenceRoots(
      [{ key: "S0", rootDir: equalBuild }],
      { liveWorkspaceRoot: equalBuild, disallowLiveImport: false },
    );
    expect(equalAllowed.ok).toBe(true);
    expect(equalAllowed.references.S0?.originVerified).toBe(true);

    const linkParent = tempDir("p73-live-link-");
    const rootLink = join(linkParent, "live-link");
    symlinkSync(equalBuild, rootLink, "dir");
    const linkedLiveAudit = resolveReferenceRoots(
      [{ key: "B1", rootDir: rootLink }],
      { liveWorkspaceRoot: equalBuild },
    );
    expect(linkedLiveAudit.ok).toBe(false);
    expect(linkedLiveAudit.references.B1?.rootDir).toBe(resolve(rootLink));
    expect(linkedLiveAudit.references.B1?.resolvedRootDir).toBe(
      realpathSync(equalBuild),
    );
    expect(
      linkedLiveAudit.crossRootViolations.some(
        (violation) =>
          violation.key === "B1" &&
          violation.code === "resolves_to_live_workspace",
      ),
    ).toBe(true);
  });

  test("detects entry symlinks into the live workspace or another root", () => {
    const live = makeEmptyDir("p73-live-entry-");
    const liveCore = join(live, "packages/core/src/index.ts");
    writeFile(liveCore, "export const live = true;\n");

    const liveLinked = makeBuild("live-linked");
    const liveCorePath = join(liveLinked, "packages/core/src/index.ts");
    rmSync(liveCorePath);
    symlinkSync(liveCore, liveCorePath);

    const liveAudit = resolveReferenceRoots(
      [{ key: "B0", rootDir: liveLinked }],
      { liveWorkspaceRoot: live },
    );
    expect(liveAudit.ok).toBe(false);
    expect(liveAudit.references.B0?.originVerified).toBe(false);
    expect(liveAudit.references.B0?.coreEntryPath).toBe(realpathSync(liveCore));
    expect(
      liveAudit.crossRootViolations.some(
        (violation) =>
          violation.key === "B0" &&
          violation.code === "entry_in_live_workspace",
      ),
    ).toBe(true);

    const other = makeBuild("other-root");
    const otherCore = join(other, "packages/core/src/index.ts");
    const crossRoot = makeBuild("cross-root");
    const crossCorePath = join(crossRoot, "packages/core/src/index.ts");
    rmSync(crossCorePath);
    symlinkSync(otherCore, crossCorePath);
    const neutralLive = makeEmptyDir("p73-neutral-live-");

    const crossAudit = resolveReferenceRoots(
      [
        { key: "B0", rootDir: crossRoot },
        { key: "B1", rootDir: other },
      ],
      { liveWorkspaceRoot: neutralLive },
    );
    expect(crossAudit.ok).toBe(false);
    expect(crossAudit.references.B0?.originVerified).toBe(false);
    expect(crossAudit.references.B1?.originVerified).toBe(true);
    expect(crossAudit.references.B0?.coreEntryPath).toBe(
      realpathSync(otherCore),
    );
    expect(
      crossAudit.crossRootViolations.some(
        (violation) =>
          violation.key === "B0" &&
          violation.code === "entry_outside_root" &&
          violation.detail.includes("core"),
      ),
    ).toBe(true);
  });

  test("checks present workspace package links for escapes and broken targets", () => {
    const live = makeEmptyDir("p73-live-workspace-link-");
    writeFile(join(live, "node_modules/third-party/index.js"), "dep\n");

    const root = makeBuild("workspace-links");
    const nodeModules = join(root, "node_modules");
    const mocaos = join(nodeModules, "@mocaos");
    mkdirSync(mocaos, { recursive: true });
    symlinkSync("../../packages/core", join(mocaos, "cortex-core"));
    symlinkSync("../../packages/mcp", join(mocaos, "cortex-mcp"));
    symlinkSync("../../packages/cli", join(mocaos, "cortex-cli"));
    // Third-party dependency links into live checkout are allowed and ignored.
    symlinkSync(
      join(live, "node_modules/third-party"),
      join(nodeModules, "third-party"),
    );

    const good = resolveReferenceRoots([{ key: "S72", rootDir: root }], {
      liveWorkspaceRoot: live,
    });
    expect(good.ok).toBe(true);
    expect(good.references.S72?.dirty).toBe(false);
    expect(good.references.S72?.originVerified).toBe(true);
    expect(good.crossRootViolations).toEqual([]);

    unlinkSync(join(mocaos, "cortex-core"));
    symlinkSync(
      join(live, "packages/core"),
      join(mocaos, "cortex-core"),
    );
    const escaped = resolveReferenceRoots([{ key: "S72", rootDir: root }], {
      liveWorkspaceRoot: live,
    });
    expect(escaped.ok).toBe(false);
    expect(escaped.references.S72?.originVerified).toBe(false);
    expect(
      escaped.crossRootViolations.some(
        (violation) =>
          violation.key === "S72" &&
          violation.code === "workspace_link_escape",
      ),
    ).toBe(true);

    unlinkSync(join(mocaos, "cortex-core"));
    symlinkSync("../../packages/missing", join(mocaos, "cortex-core"));
    const broken = resolveReferenceRoots([{ key: "S72", rootDir: root }], {
      liveWorkspaceRoot: live,
    });
    expect(broken.ok).toBe(false);
    expect(broken.references.S72?.originVerified).toBe(false);
    expect(
      broken.crossRootViolations.some(
        (violation) =>
          violation.key === "S72" &&
          violation.code === "workspace_link_escape",
      ),
    ).toBe(true);
  });

  test("defaults liveWorkspaceRoot to the module repo root and resolves missing overrides", () => {
    const build = makeBuild("cwd-default");
    const audit = resolveReferenceRoots([{ key: "C", rootDir: build }]);
    const expectedRepoRoot = realpathSync(
      resolve(dirname(fileURLToPath(import.meta.url)), "../../.."),
    );
    expect(audit.liveWorkspaceRoot).toBe(expectedRepoRoot);
    expect(audit.ok).toBe(true);
    expect(audit.references.C?.originVerified).toBe(true);

    const nonexistentLive = join(
      tempDir("p73-nonexistent-live-"),
      "does-not-exist",
    );
    const overrideAudit = resolveReferenceRoots(
      [{ key: "C", rootDir: build }],
      { liveWorkspaceRoot: nonexistentLive },
    );
    expect(overrideAudit.liveWorkspaceRoot).toBe(resolve(nonexistentLive));
    expect(overrideAudit.ok).toBe(true);
  });
});
