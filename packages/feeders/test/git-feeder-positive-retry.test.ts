/**
 * Positive control: retrying a sync at the identical commit must retry tracked
 * paths that could not be read on the first attempt, and a rename must not
 * drop the old path before the new path is admitted.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type EvidenceRecord,
} from "@mocaos/cortex-core";

import { GitFeeder } from "../src/index.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    (cleanups.pop() as () => void)();
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(repo: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function initRepo(prefix: string): string {
  const repo = tempDir(prefix);
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.email", "tester@example.com"]);
  git(repo, ["config", "user.name", "Tester"]);
  git(repo, ["config", "commit.gpgsign", "false"]);
  return repo;
}

function write(repo: string, path: string, content: string): void {
  const absolute = join(repo, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content, "utf8");
}

function commitAll(repo: string, message: string): string {
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", message]);
  return git(repo, ["rev-parse", "HEAD"]).trim();
}

function setup() {
  const engine = new CortexEngine();
  cleanups.push(() => engine.close());
  const human = generateKeypair("human:feeder", "human");
  engine.registerPrincipal(human);
  return { engine, human, scopeId: DEFAULT_PRIVATE_SCOPE_ID };
}

function recordsFor(records: EvidenceRecord[], suffix: string): EvidenceRecord[] {
  return records.filter((record) => String(record.sourceUri ?? "").endsWith(suffix));
}

function hasUriSuffix(records: Array<{ sourceUri?: string | null }>, suffix: string): boolean {
  return records.some((record) => String(record.sourceUri ?? "").endsWith(suffix));
}

describe("GitFeeder positive retry control", () => {
  test("retrying sync at the identical commit ingests a tracked file that was unreadable on the first attempt", async () => {
    const repo = initRepo("cortex-git-positive-retry-");
    const repoName = basename(repo);
    const pendingBody = "# Pending\n\nPending dossier carries the deltasearch marker for retrieval.\n";
    write(repo, "src/alpha.md", "# Alpha\n\nAlpha dossier carries the alphamarker token.\n");
    write(repo, "src/pending.md", pendingBody);
    const commitC = commitAll(repo, "seed commit C");

    // Make one tracked path unreadable in the working tree during the first
    // sync of C without creating a new commit.
    rmSync(join(repo, "src/pending.md"));

    const { engine, human, scopeId } = setup();
    const feeder = new GitFeeder({ repoDir: repo, engine, signer: human, scopeId });

    const first = await feeder.sync();
    expect(first.commit).toBe(commitC);
    expect(first.initialSync).toBe(true);
    const afterFirst = engine.listEvidence(scopeId);
    expect(recordsFor(afterFirst, "/src/alpha.md").length).toBeGreaterThan(0);
    expect(recordsFor(afterFirst, "/src/pending.md")).toHaveLength(0);
    const alphaIds = recordsFor(afterFirst, "/src/alpha.md").map((record) => record.id);

    // File becomes readable again; no new commit is created.
    expect(git(repo, ["rev-parse", "HEAD"]).trim()).toBe(commitC);
    write(repo, "src/pending.md", pendingBody);

    const retry = await feeder.sync();
    expect(retry.commit).toBe(commitC);
    expect(retry.previousCommit).toBe(commitC);
    expect(git(repo, ["rev-parse", "HEAD"]).trim()).toBe(commitC);

    const afterRetry = engine.listEvidence(scopeId);
    const pendingRecords = recordsFor(afterRetry, "/src/pending.md");
    expect(pendingRecords.length).toBeGreaterThan(0);
    for (const record of pendingRecords) {
      expect(record.sourceClass).toBe("git_commit");
      expect(String(record.sourceUri)).toBe(`git://${repoName}/src/pending.md`);
      const meta = (record.metadata ?? {}) as Record<string, unknown>;
      expect(meta.gitCommit).toBe(commitC);
      expect(meta.gitPath).toBe("src/pending.md");
    }
    // The previously ingested file is retained unchanged, not duplicated.
    expect(recordsFor(afterRetry, "/src/alpha.md").map((record) => record.id)).toEqual(alphaIds);

    const recall = await engine.recall({ scopeId, query: "pending deltasearch marker", k: 10 });
    expect(recall.items.some((item) => String(item.sourceUri ?? "").endsWith("/src/pending.md"))).toBe(true);
    expect(recall.items.some((item) => item.content.includes("deltasearch"))).toBe(true);

    const state = feeder.loadState();
    expect(state.lastCommit).toBe(commitC);
    expect(Object.keys(state.files)).toContain("src/pending.md");
  });

  test("a rename interrupted by an unreadable destination cleanly replaces the old path after retry at the same commit", async () => {
    const repo = initRepo("cortex-git-positive-rename-");
    const repoName = basename(repo);
    const body = "# Dossier\n\nRenamed dossier carries the renamefetch marker for retrieval.\n";
    write(repo, "docs/old-path.md", body);
    const commitC = commitAll(repo, "seed old path");

    const { engine, human, scopeId } = setup();
    const feeder = new GitFeeder({ repoDir: repo, engine, signer: human, scopeId });
    await feeder.sync();
    const oldRecords = recordsFor(engine.listEvidence(scopeId), "/docs/old-path.md");
    expect(oldRecords.length).toBeGreaterThan(0);
    const oldIds = oldRecords.map((record) => record.id);

    // Commit a true rename (identical content) as commit D.
    rmSync(join(repo, "docs/old-path.md"));
    write(repo, "docs/new-path.md", body);
    const commitD = commitAll(repo, "rename old path to new path");
    expect(commitD).not.toBe(commitC);

    // Destination is tracked at D but missing from the working tree on the
    // first sync of D, so it cannot be read yet.
    rmSync(join(repo, "docs/new-path.md"));

    const interrupted = await feeder.sync();
    expect(interrupted.commit).toBe(commitD);
    // Old path must survive until the new path is admitted.
    expect(recordsFor(engine.listEvidence(scopeId), "/docs/new-path.md")).toHaveLength(0);
    for (const id of oldIds) {
      expect(engine.getEvidence(id)?.status).toBe("active");
    }
    expect(hasUriSuffix(await engine.recall({ scopeId, query: "renamefetch", k: 10 }).then((r) => r.items), "/docs/old-path.md")).toBe(true);

    // Destination becomes readable; retry at the identical commit D.
    write(repo, "docs/new-path.md", body);
    expect(git(repo, ["rev-parse", "HEAD"]).trim()).toBe(commitD);

    const retry = await feeder.sync();
    expect(retry.commit).toBe(commitD);
    expect(retry.previousCommit).toBe(commitD);

    const afterRetry = engine.listEvidence(scopeId);
    const newRecords = recordsFor(afterRetry, "/docs/new-path.md");
    expect(newRecords.length).toBeGreaterThan(0);
    for (const record of newRecords) {
      expect(record.sourceClass).toBe("git_commit");
      expect(String(record.sourceUri)).toBe(`git://${repoName}/docs/new-path.md`);
      const meta = (record.metadata ?? {}) as Record<string, unknown>;
      expect(meta.gitCommit).toBe(commitD);
      expect(meta.gitPath).toBe("docs/new-path.md");
    }

    // The completed rename retracts the old path cleanly.
    for (const id of oldIds) {
      expect(engine.getEvidence(id)?.status).toBe("retracted");
    }
    expect(recordsFor(afterRetry, "/docs/old-path.md")).toHaveLength(0);

    const recallNew = await engine.recall({ scopeId, query: "renamed dossier renamefetch", k: 10 });
    expect(recallNew.items.some((item) => String(item.sourceUri ?? "").endsWith("/docs/new-path.md"))).toBe(true);
    const recallOldPath = await engine.recall({ scopeId, query: "renamefetch old-path", k: 10 });
    expect(recallOldPath.items.some((item) => String(item.sourceUri ?? "").endsWith("/docs/old-path.md"))).toBe(false);

    const state = feeder.loadState();
    expect(state.lastCommit).toBe(commitD);
    expect(Object.keys(state.files)).toContain("docs/new-path.md");
    expect(Object.keys(state.files)).not.toContain("docs/old-path.md");
  });
});
