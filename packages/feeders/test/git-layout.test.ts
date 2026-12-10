/**
 * Wave 30 Slice D — subprocess-free git layout detection.
 *
 * The detector is the zero-spawn replacement for `git rev-parse`, so the tests
 * pin its three real-world shapes: a normal checkout, a linked worktree
 * (`.git` file + `commondir`), and a detached `HEAD`, plus credential
 * stripping on the origin URL.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { detectGitRepoLayout, gitRepoSlugFromUrl, stripCredentials } from "../src/index.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) (cleanups.pop() as () => void)();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(path: string, content: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
}

function normalRepo(options: {
  head?: string;
  branch?: string;
  originUrl?: string;
} = {}): string {
  const repo = tempDir("cortex-git-layout-");
  mkdirSync(join(repo, ".git"), { recursive: true });
  write(join(repo, ".git", "HEAD"), options.head ?? `ref: refs/heads/${options.branch ?? "main"}\n`);
  const config = [
    '[core]\n\tbare = false\n',
    options.originUrl
      ? `[remote "origin"]\n\turl = ${options.originUrl}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`
      : "",
    '[branch "main"]\n\tremote = origin\n',
  ].join("");
  write(join(repo, ".git", "config"), config);
  return repo;
}

describe("detectGitRepoLayout — normal repository", () => {
  test("resolves the repo root, branch and credential-free origin URL", () => {
    const repo = normalRepo({
      originUrl: "https://user:super-secret@github.com/acme/widgets.git",
    });
    mkdirSync(join(repo, "src", "deep"), { recursive: true });

    const layout = detectGitRepoLayout(join(repo, "src", "deep"));
    expect(layout).toBeDefined();
    expect(layout?.repoRoot).toBe(repo);
    expect(layout?.gitDir).toBe(join(repo, ".git"));
    expect(layout?.commonDir).toBe(join(repo, ".git"));
    expect(layout?.isWorktree).toBe(false);
    expect(layout?.branch).toBe("main");
    expect(layout?.detached).toBe(false);
    expect(layout?.remoteOriginUrl).toBe("https://github.com/acme/widgets.git");
    expect(layout?.remoteOriginUrl).not.toContain("super-secret");
    expect(layout?.remoteOriginUrl).not.toContain("user:");
    expect(layout?.repoSlug).toBe("acme/widgets");
  });

  test("resolves a symbolic HEAD commit through loose refs", () => {
    const repo = normalRepo({ branch: "feature/deep-work" });
    const sha = "a".repeat(40);
    write(join(repo, ".git", "refs", "heads", "feature", "deep-work"), `${sha}\n`);

    const layout = detectGitRepoLayout(repo);
    expect(layout?.branch).toBe("feature/deep-work");
    expect(layout?.headSha).toBe(sha);
    expect(layout?.detached).toBe(false);
  });

  test("resolves a symbolic HEAD commit through packed-refs", () => {
    const repo = normalRepo({ branch: "release" });
    const sha = "b".repeat(40);
    write(
      join(repo, ".git", "packed-refs"),
      `# pack-refs with: peeled fully-peeled sorted\n${sha} refs/heads/release\n`,
    );

    const layout = detectGitRepoLayout(repo);
    expect(layout?.headSha).toBe(sha);
  });

  test("detached HEAD returns the raw object id and no branch", () => {
    const sha = "c".repeat(40);
    const repo = normalRepo({ head: `${sha}\n` });

    const layout = detectGitRepoLayout(repo);
    expect(layout?.branch).toBeNull();
    expect(layout?.detached).toBe(true);
    expect(layout?.headSha).toBe(sha);
  });

  test("returns undefined outside a repository", () => {
    const dir = tempDir("cortex-git-layout-none-");
    expect(detectGitRepoLayout(dir)).toBeUndefined();
    expect(detectGitRepoLayout(join(dir, "does-not-exist"))).toBeUndefined();
  });

  test("a malformed .git file stops instead of walking up to a parent repo", () => {
    const repo = normalRepo();
    const nested = join(repo, "nested");
    write(join(nested, ".git"), "this is not a gitdir pointer\n");
    expect(detectGitRepoLayout(nested)).toBeNull();
  });

  test("a .git file pointing at a missing gitdir is corrupt, not a parent lookup", () => {
    const repo = normalRepo();
    const nested = join(repo, "broken");
    write(join(nested, ".git"), "gitdir: /definitely/not/a/git/dir\n");
    expect(detectGitRepoLayout(nested)).toBeNull();
  });
});

describe("detectGitRepoLayout — linked worktree", () => {
  test("follows the .git file and commondir to the shared config", () => {
    const main = normalRepo({
      originUrl: "https://token@gitlab.com/group/platform/cortex.git",
    });
    const worktree = tempDir("cortex-git-worktree-");
    const mainGit = join(main, ".git");
    const worktreeGit = join(mainGit, "worktrees", "wt-feature");
    mkdirSync(worktreeGit, { recursive: true });
    write(
      join(worktree, ".git"),
      `gitdir: ${worktreeGit}\n`,
    );
    write(join(worktreeGit, "HEAD"), "ref: refs/heads/feature/worktree\n");
    write(join(worktreeGit, "commondir"), "../..\n");

    const layout = detectGitRepoLayout(worktree);
    expect(layout?.repoRoot).toBe(worktree);
    expect(layout?.gitDir).toBe(worktreeGit);
    expect(layout?.commonDir).toBe(mainGit);
    expect(layout?.isWorktree).toBe(true);
    expect(layout?.branch).toBe("feature/worktree");
    // The origin URL lives in the shared config, not the per-worktree dir.
    expect(layout?.remoteOriginUrl).toBe("https://gitlab.com/group/platform/cortex.git");
    expect(layout?.repoSlug).toBe("platform/cortex");
  });

  test("supports a relative gitdir pointer", () => {
    const main = normalRepo();
    // A linked worktree is a sibling directory with a relative pointer back
    // into the main repository's `.git/worktrees/<name>` directory.
    const worktree = join(main, "wt-rel");
    mkdirSync(worktree, { recursive: true });
    const worktreeGit = join(main, ".git", "worktrees", "rel");
    mkdirSync(worktreeGit, { recursive: true });
    write(join(worktree, ".git"), "gitdir: ../.git/worktrees/rel\n");
    write(join(worktreeGit, "HEAD"), "ref: refs/heads/rel\n");
    write(join(worktreeGit, "commondir"), "../..\n");

    const layout = detectGitRepoLayout(worktree);
    expect(layout?.gitDir).toBe(worktreeGit);
    expect(layout?.commonDir).toBe(join(main, ".git"));
    expect(layout?.isWorktree).toBe(true);
  });
});

describe("credential stripping and slugs", () => {
  test("strips user:password and bare tokens from http(s) URLs", () => {
    expect(stripCredentials("https://user:pass@github.com/acme/widgets.git")).toBe(
      "https://github.com/acme/widgets.git",
    );
    expect(stripCredentials("https://ghp_token@github.com/acme/widgets.git")).toBe(
      "https://github.com/acme/widgets.git",
    );
    expect(stripCredentials("http://127.0.0.1:8787/mcp")).toBe("http://127.0.0.1:8787/mcp");
    expect(stripCredentials("ssh://git@github.com/acme/widgets.git")).toBe(
      "ssh://git@github.com/acme/widgets.git",
    );
    expect(stripCredentials("ssh://user:pass@github.com/acme/widgets.git")).toBe(
      "ssh://github.com/acme/widgets.git",
    );
    expect(stripCredentials("git@github.com:acme/widgets.git")).toBe(
      "git@github.com:acme/widgets.git",
    );
  });

  test("derives owner/repo from http, ssh and scp-like URLs", () => {
    expect(gitRepoSlugFromUrl("https://github.com/acme/widgets.git")).toBe("acme/widgets");
    expect(gitRepoSlugFromUrl("ssh://git@github.com/acme/widgets.git")).toBe("acme/widgets");
    expect(gitRepoSlugFromUrl("git@github.com:acme/widgets.git")).toBe("acme/widgets");
    expect(gitRepoSlugFromUrl("file:///srv/git/solo.git")).toBe("git/solo");
    expect(gitRepoSlugFromUrl("https://example.com/")).toBeUndefined();
  });
});
