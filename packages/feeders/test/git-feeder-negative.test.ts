/**
 * Wave 103 p103-31 — GitFeeder negative counterexamples with matched recovery controls.
 *
 * 1. An interrupted rename (destination unreadable in the working tree at sync
 *    time) must NOT tombstone or withdraw the prior path's evidence/beliefs.
 *    Once the destination becomes readable, retrying at the same commit must
 *    converge: prior path retracted, destination ingested.
 * 2. Files unreadable at commit C must NOT be silently skipped forever when
 *    sync is retried at commit C. Once readable, a same-commit retry must
 *    ingest them instead of short-circuiting on `commitUnchanged`.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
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

function setup() {
  const engine = new CortexEngine();
  cleanups.push(() => engine.close());
  const human = generateKeypair("human:feeder", "human");
  engine.registerPrincipal(human);
  return { engine, human, scopeId: DEFAULT_PRIVATE_SCOPE_ID };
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

function metadata(record: EvidenceRecord): Record<string, unknown> {
  return (record.metadata ?? {}) as Record<string, unknown>;
}

function contentOf(record: EvidenceRecord): string {
  return String(record.content ?? "");
}

function recordsFor(records: EvidenceRecord[], suffix: string): EvidenceRecord[] {
  return records.filter((record) => String(record.sourceUri ?? "").endsWith(suffix));
}

/**
 * Break working-tree readability deterministically without depending on chmod
 * semantics: a dangling symlink fails readFileSync with ENOENT even as root.
 * The committed blob is untouched; only the checkout path is unreadable.
 */
function makeUnreadable(repo: string, path: string): void {
  const absolute = join(repo, path);
  rmSync(absolute, { force: true });
  symlinkSync("cortex-missing-target", absolute);
}

function restoreReadable(repo: string, path: string, content: string): void {
  const absolute = join(repo, path);
  try {
    unlinkSync(absolute);
  } catch {
    // already absent
  }
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content, "utf8");
}

const LEGACY =
  "# Ledger\n\nlegacy-rename-token retained across the interrupted rename.\n";
const GUIDE_V1 = "# Guide\n\nguide-original-token before commit C.\n";
const GUIDE_V2 = "# Guide\n\nguide-updated-token at commit C.\n";
const PROBE_V2 = "# Probe\n\nprobe-added-token at commit C.\n";

async function interruptedRenameFixture() {
  const repo = initRepo("cortex-git-neg-rename-");
  const repoName = basename(repo);
  write(repo, "src/old.md", LEGACY);
  const firstCommit = commitAll(repo, "seed old path");
  const { engine, human, scopeId } = setup();
  const feeder = new GitFeeder({ repoDir: repo, engine, signer: human, scopeId });
  const initial = await feeder.sync();
  expect(initial.commit).toBe(firstCommit);

  const oldRecords = recordsFor(engine.listEvidence(scopeId), "/src/old.md");
  expect(oldRecords.length).toBeGreaterThan(0);
  expect(String(oldRecords[0]?.sourceUri)).toBe(`git://${repoName}/src/old.md`);

  git(repo, ["mv", "src/old.md", "src/new.md"]);
  const renameCommit = commitAll(repo, "rename old to new");
  expect(renameCommit).not.toBe(firstCommit);

  // Commit C2 contains the rename, but the destination is unreadable on disk.
  makeUnreadable(repo, "src/new.md");
  return { repo, repoName, engine, feeder, scopeId, firstCommit, renameCommit, oldRecords };
}

async function unreadableAtCommitFixture() {
  const repo = initRepo("cortex-git-neg-unreadable-");
  write(repo, "docs/guide.md", GUIDE_V1);
  const firstCommit = commitAll(repo, "seed guide");
  const { engine, human, scopeId } = setup();
  const feeder = new GitFeeder({ repoDir: repo, engine, signer: human, scopeId });
  const initial = await feeder.sync();
  expect(initial.commit).toBe(firstCommit);

  write(repo, "docs/guide.md", GUIDE_V2);
  write(repo, "src/probe.md", PROBE_V2);
  const secondCommit = commitAll(repo, "update guide and add probe at commit C");
  expect(secondCommit).not.toBe(firstCommit);

  // Both paths are tracked at commit C but unreadable in the working tree.
  makeUnreadable(repo, "src/probe.md");
  makeUnreadable(repo, "docs/guide.md");
  return { repo, engine, feeder, scopeId, firstCommit, secondCommit };
}

describe("GitFeeder negative counterexamples", () => {
  test("interrupted rename keeps prior-path evidence and state active", async () => {
    const { engine, feeder, scopeId, oldRecords } = await interruptedRenameFixture();

    const interrupted = await feeder.sync();
    expect(interrupted.commitUnchanged).toBe(false);
    expect(interrupted.chunksForgotten).toBe(0);

    // Prior path's signed evidence must not be tombstoned before the
    // destination is admitted.
    for (const record of oldRecords) {
      expect(engine.getEvidence(record.id)?.status).toBe("active");
    }
    const active = engine.listEvidence(scopeId);
    expect(recordsFor(active, "/src/old.md").length).toBeGreaterThan(0);
    expect(recordsFor(active, "/src/new.md")).toHaveLength(0);

    // Prior path's belief/state must remain tracked for the next retry.
    expect(feeder.loadState().files["src/old.md"]).toBeDefined();

    const recall = await engine.recall({ scopeId, query: "legacy-rename-token", k: 10 });
    expect(
      recall.items.some((item) => String(item.sourceUri ?? "").endsWith("/src/old.md")),
    ).toBe(true);
  });

  test("rename recovery converges once destination is readable at the same commit", async () => {
    const { repo, engine, feeder, scopeId, renameCommit, oldRecords } =
      await interruptedRenameFixture();

    await feeder.sync(); // interrupted: destination unreadable

    // Only readability changes — same commit, same paths.
    restoreReadable(repo, "src/new.md", LEGACY);
    const recovered = await feeder.sync();
    expect(recovered.commit).toBe(renameCommit);

    for (const record of oldRecords) {
      expect(engine.getEvidence(record.id)?.status).toBe("retracted");
    }
    const active = engine.listEvidence(scopeId);
    expect(recordsFor(active, "/src/old.md")).toHaveLength(0);
    const newRecords = recordsFor(active, "/src/new.md");
    expect(newRecords.length).toBeGreaterThan(0);
    for (const record of newRecords) {
      expect(metadata(record).gitCommit).toBe(renameCommit);
    }

    const state = feeder.loadState();
    expect(state.lastCommit).toBe(renameCommit);
    expect(state.files["src/old.md"]).toBeUndefined();
    expect(state.files["src/new.md"]).toBeDefined();

    const recall = await engine.recall({ scopeId, query: "legacy-rename-token", k: 10 });
    expect(
      recall.items.some((item) => String(item.sourceUri ?? "").endsWith("/src/new.md")),
    ).toBe(true);
    expect(
      recall.items.some((item) => String(item.sourceUri ?? "").endsWith("/src/old.md")),
    ).toBe(false);
  });

  test("unreadable files at commit C are ingested when sync retries at the same commit once readable", async () => {
    const { repo, engine, feeder, scopeId, secondCommit } =
      await unreadableAtCommitFixture();

    const interrupted = await feeder.sync();
    expect(interrupted.commit).toBe(secondCommit);

    // While unreadable: the added path is not admitted and the modified path's
    // prior evidence is retained (not tombstoned by the silent read failure).
    const duringOutage = engine.listEvidence(scopeId);
    expect(recordsFor(duringOutage, "/src/probe.md")).toHaveLength(0);
    const guideBefore = recordsFor(duringOutage, "/docs/guide.md");
    expect(guideBefore.length).toBeGreaterThan(0);
    for (const record of guideBefore) {
      expect(engine.getEvidence(record.id)?.status).toBe("active");
    }

    // Retry at the SAME commit C — no new commit, no unrelated change.
    restoreReadable(repo, "src/probe.md", PROBE_V2);
    restoreReadable(repo, "docs/guide.md", GUIDE_V2);
    const retried = await feeder.sync();
    expect(retried.commit).toBe(secondCommit);

    const active = engine.listEvidence(scopeId);
    const probe = recordsFor(active, "/src/probe.md");
    const guide = recordsFor(active, "/docs/guide.md");
    expect(probe.length).toBeGreaterThan(0);
    expect(guide.length).toBeGreaterThan(0);
    for (const record of [...probe, ...guide]) {
      expect(metadata(record).gitCommit).toBe(secondCommit);
    }
    expect(probe.some((record) => contentOf(record).includes("probe-added-token"))).toBe(
      true,
    );
    expect(guide.some((record) => contentOf(record).includes("guide-updated-token"))).toBe(
      true,
    );
    expect(feeder.loadState().files["src/probe.md"]).toBeDefined();
    expect(feeder.loadState().files["docs/guide.md"]).toBeDefined();

    const recall = await engine.recall({ scopeId, query: "probe-added-token", k: 10 });
    expect(
      recall.items.some((item) => String(item.sourceUri ?? "").endsWith("/src/probe.md")),
    ).toBe(true);
  });
});

describe("GitFeeder matched recovery controls (readable baseline)", () => {
  test("readable rename at commit C converges in one sync and stabilizes on retry", async () => {
    const repo = initRepo("cortex-git-ctl-rename-");
    write(repo, "src/old.md", LEGACY);
    const firstCommit = commitAll(repo, "seed old path");
    const { engine, human, scopeId } = setup();
    const feeder = new GitFeeder({ repoDir: repo, engine, signer: human, scopeId });
    const initial = await feeder.sync();
    expect(initial.commit).toBe(firstCommit);
    const oldRecords = recordsFor(engine.listEvidence(scopeId), "/src/old.md");
    expect(oldRecords.length).toBeGreaterThan(0);

    git(repo, ["mv", "src/old.md", "src/new.md"]);
    const renameCommit = commitAll(repo, "rename old to new");

    const synced = await feeder.sync();
    expect(synced.commit).toBe(renameCommit);
    expect(synced.filesRenamed).toBe(1);
    expect(synced.filesAdded).toBe(1);
    for (const record of oldRecords) {
      expect(engine.getEvidence(record.id)?.status).toBe("retracted");
    }
    const active = engine.listEvidence(scopeId);
    expect(recordsFor(active, "/src/old.md")).toHaveLength(0);
    expect(recordsFor(active, "/src/new.md").length).toBeGreaterThan(0);

    const retry = await feeder.sync();
    expect(retry.commitUnchanged).toBe(true);
    expect(retry.chunksAdded).toBe(0);
    expect(retry.chunksForgotten).toBe(0);
  });

  test("readable files at commit C ingest in one sync and retry at same commit is a no-op", async () => {
    const repo = initRepo("cortex-git-ctl-readable-");
    write(repo, "docs/guide.md", GUIDE_V1);
    const firstCommit = commitAll(repo, "seed guide");
    const { engine, human, scopeId } = setup();
    const feeder = new GitFeeder({ repoDir: repo, engine, signer: human, scopeId });
    const initial = await feeder.sync();
    expect(initial.commit).toBe(firstCommit);

    write(repo, "docs/guide.md", GUIDE_V2);
    write(repo, "src/probe.md", PROBE_V2);
    const secondCommit = commitAll(repo, "update guide and add probe at commit C");

    const synced = await feeder.sync();
    expect(synced.commit).toBe(secondCommit);
    expect(synced.filesModified).toBe(1);
    expect(synced.filesAdded).toBe(1);
    const active = engine.listEvidence(scopeId);
    expect(recordsFor(active, "/src/probe.md").length).toBeGreaterThan(0);
    expect(
      recordsFor(active, "/docs/guide.md").some((record) =>
        contentOf(record).includes("guide-updated-token"),
      ),
    ).toBe(true);

    const retry = await feeder.sync();
    expect(retry.commitUnchanged).toBe(true);
    expect(retry.chunksAdded).toBe(0);
    expect(retry.chunksForgotten).toBe(0);
  });
});
