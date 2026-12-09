import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type EvidenceRecord,
} from "@mocaos/cortex-core";

import {
  DEFAULT_GITHUB_GLOBS,
  GitConnectionStore,
  decryptRepoToken,
  encryptRepoToken,
  repoSlugFromUrl,
  sanitizeErrorMessage,
  syncGitConnection,
  validateRepoUrl,
} from "../src/github-sync.ts";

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

function setup() {
  const engine = new CortexEngine();
  cleanups.push(() => engine.close());
  const human = generateKeypair("human:github-sync", "human");
  engine.registerPrincipal(human);
  const store = new GitConnectionStore(engine.db, Buffer.from("test-master-key"));
  return { engine, human, scopeId: DEFAULT_PRIVATE_SCOPE_ID, store };
}

function git(repo: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
}

function initRepo(): string {
  const repo = tempDir("cortex-gh-src-");
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.email", "tester@example.com"]);
  git(repo, ["config", "user.name", "Tester"]);
  git(repo, ["config", "commit.gpgsign", "false"]);
  return repo;
}

function commit(repo: string, message: string): string {
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", message]);
  return git(repo, ["rev-parse", "HEAD"]).trim();
}

function metadata(record: EvidenceRecord): Record<string, unknown> {
  return (record.metadata ?? {}) as Record<string, unknown>;
}

const ALPHA_V1 =
  "# Alpha\n\nAlpha paragraph about embeddings and vector search in the alpha guide.\n";
const BETA_V1 = "# Beta\n\nZebrafish marker content that will be deleted in the next commit.\n";
const GAMMA_V1 = "# Gamma\n\nGraph conservation keeps provenance intact across chunks.\n";

describe("github-sync URL validation", () => {
  test("accepts https and rejects option injection, whitespace and local paths", () => {
    expect(validateRepoUrl("https://github.com/org/repo.git")).toBe(
      "https://github.com/org/repo.git",
    );
    expect(validateRepoUrl("http://gitea.lan/org/repo.git")).toBe(
      "http://gitea.lan/org/repo.git",
    );
    expect(() => validateRepoUrl("-upload-pack=evil")).toThrow();
    expect(() => validateRepoUrl("--upload-pack=touch pwned")).toThrow();
    expect(() => validateRepoUrl("https://github.com/org/repo;rm -rf")).toThrow();
    expect(() => validateRepoUrl("https://github.com/org/repo with space")).toThrow();
    expect(() => validateRepoUrl("file:///tmp/repo")).toThrow();
    expect(() => validateRepoUrl("/tmp/repo")).toThrow();
    expect(validateRepoUrl("file:///tmp/repo", true)).toBe("file:///tmp/repo");
    expect(validateRepoUrl("/tmp/repo", true)).toBe("/tmp/repo");
    expect(() => validateRepoUrl("ssh://git@github.com/org/repo.git")).toThrow();
  });

  test("builds compact slugs and redacts credentials from errors", () => {
    expect(repoSlugFromUrl("https://github.com/org/repo.git")).toBe("org/repo");
    expect(repoSlugFromUrl("https://github.com/org/repo/")).toBe("org/repo");
    expect(repoSlugFromUrl("file:///tmp/repo.git")).toBe("repo");

    const token = "ghp_SUPERSECRETTOKEN123456";
    const message = `fatal: unable to access 'https://x-access-token:${token}@github.com/org/repo.git/': 403`;
    const redacted = sanitizeErrorMessage(message, token);
    expect(redacted).not.toContain(token);
    expect(redacted).not.toContain("x-access-token:");
    expect(redacted).toContain("https://github.com/org/repo.git/");
    const generic = sanitizeErrorMessage(
      "fatal: https://user:pass@example.com/org/repo.git failed",
    );
    expect(generic).not.toContain("user:pass");
  });
});

describe("github-sync token encryption", () => {
  test("round-trips AES-256-GCM and never stores plaintext", () => {
    const masterKey = Buffer.from("correct horse battery staple");
    const token = "ghp_roundtripTokenOfUnusualLength";
    const encrypted = encryptRepoToken(token, masterKey);
    expect(encrypted.ciphertext).not.toContain(token);
    expect(encrypted.iv.length).toBeGreaterThan(0);
    expect(encrypted.tag.length).toBeGreaterThan(0);
    expect(decryptRepoToken(encrypted.ciphertext, encrypted.iv, encrypted.tag, masterKey)).toBe(
      token,
    );
    expect(() =>
      decryptRepoToken(encrypted.ciphertext, encrypted.iv, encrypted.tag, Buffer.from("other")),
    ).toThrow();

    const { engine, scopeId, store } = setup();
    const connection = store.create({
      scopeId,
      repoUrl: "https://github.com/org/private-docs.git",
      branch: "main",
      token,
    });
    expect(connection.hasToken).toBe(true);
    expect(store.decryptTokenFor(connection.id)).toBe(token);
    expect(store.list(scopeId).some((record) => record.hasToken)).toBe(true);
    expect(JSON.stringify(store.get(connection.id))).not.toContain(token);
    expect(JSON.stringify(store.list())).not.toContain(token);

    const raw = engine.db
      .prepare("SELECT * FROM git_connections WHERE id = ?")
      .get<Record<string, unknown>>(connection.id) as Record<string, unknown>;
    expect(JSON.stringify(raw)).not.toContain(token);
    expect(raw.token_ciphertext).not.toBe(token);

    store.markStatus(connection.id, "error", { error: `clone failed with ${token}` });
    const errored = store.get(connection.id) as { lastError?: string };
    expect(errored.lastError).toBeDefined();
    expect(String(errored.lastError)).not.toContain(token);
    expect(String(errored.lastError)).toContain("***");

    store.update(connection.id, { token: null });
    expect(store.get(connection.id)?.hasToken).toBe(false);
    expect(store.decryptTokenFor(connection.id)).toBeUndefined();
  });
});

describe("github-sync connection store", () => {
  test("validates branches/globs and supports update, list and delete", () => {
    const { scopeId, store } = setup();
    expect(() =>
      store.create({
        scopeId,
        repoUrl: "https://github.com/org/repo.git",
        branch: "--upload-pack=evil",
      }),
    ).toThrow();
    expect(() =>
      store.create({ scopeId, repoUrl: "https://github.com/org/repo.git", branch: "a..b" }),
    ).toThrow();
    expect(() =>
      store.create({ scopeId, repoUrl: "https://github.com/org/repo.git", globs: [] }),
    ).toThrow();

    const created = store.create({ scopeId, repoUrl: "https://github.com/org/repo.git" });
    expect(created.name).toBe("org/repo");
    expect(created.branch).toBe("main");
    expect(created.globs).toEqual([...DEFAULT_GITHUB_GLOBS]);
    expect(created.autoSyncMinutes).toBe(0);
    expect(created.lastStatus).toBe("idle");
    expect(created.hasToken).toBe(false);
    expect(created.documentCount).toBe(0);
    expect(store.list(scopeId)).toHaveLength(1);
    expect(store.list("scope_other")).toHaveLength(0);

    const updated = store.update(created.id, {
      name: "Docs",
      branch: "release/1.x",
      globs: ["**/*.md"],
      autoSyncMinutes: 15,
    });
    expect(updated?.name).toBe("Docs");
    expect(updated?.branch).toBe("release/1.x");
    expect(updated?.globs).toEqual(["**/*.md"]);
    expect(updated?.autoSyncMinutes).toBe(15);
    expect(updated?.lastStatus).toBe("idle");

    store.markStatus(created.id, "ok", {
      commitSha: "abc123",
      syncedAt: Date.now(),
      documentCount: 4,
    });
    const marked = store.get(created.id);
    expect(marked?.lastStatus).toBe("ok");
    expect(marked?.lastCommitSha).toBe("abc123");
    expect(marked?.documentCount).toBe(4);
    expect(marked?.lastSyncedAt).toBeGreaterThan(0);

    expect(store.delete(created.id)).toBe(true);
    expect(store.delete(created.id)).toBe(false);
    expect(store.get(created.id)).toBeUndefined();
  });
});

describe("github-sync syncGitConnection", () => {
  test("initial sync ingests matching files and re-sync skips unchanged ones", async () => {
    const repo = initRepo();
    writeFileSync(join(repo, "alpha.md"), ALPHA_V1, "utf8");
    writeFileSync(join(repo, "beta.md"), BETA_V1, "utf8");
    writeFileSync(join(repo, "gamma.md"), GAMMA_V1, "utf8");
    writeFileSync(join(repo, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d]));
    const firstCommit = commit(repo, "one");

    const { engine, human, scopeId, store } = setup();
    const reposDir = tempDir("cortex-gh-repos-");
    const connection = store.create({
      scopeId,
      repoUrl: repo,
      branch: "main",
      allowLocalRepo: true,
    });

    const result = await syncGitConnection({
      engine,
      signer: human,
      store,
      connectionId: connection.id,
      reposDir,
      allowLocalRepo: true,
    });

    expect(result.commitSha).toBe(firstCommit);
    expect(result.filesScanned).toBe(3);
    expect(result.filesIngested).toBe(3);
    expect(result.filesSkipped).toBe(0);
    expect(result.evidenceCount).toBeGreaterThan(0);
    expect(result.elapsedMs).toBeGreaterThanOrEqual(0);

    const afterFirst = engine.listEvidence(scopeId);
    expect(afterFirst.length).toBeGreaterThan(0);
    const slug = repoSlugFromUrl(repo);
    for (const record of afterFirst) {
      expect(record.sourceClass).toBe("github");
      expect(String(record.sourceUri).startsWith(`github://${slug}/`)).toBe(true);
      const meta = metadata(record);
      expect(meta.repoUrl).toBe(repo);
      expect(meta.branch).toBe("main");
      expect(meta.commitSha).toBe(firstCommit);
      expect(meta.connectionId).toBe(connection.id);
      expect(typeof meta.fileSha).toBe("string");
      expect(typeof meta.path).toBe("string");
    }
    expect(afterFirst.some((record) => String(record.sourceUri).endsWith("/alpha.md"))).toBe(true);
    expect(afterFirst.some((record) => String(record.sourceUri).endsWith(".png"))).toBe(false);

    const stored = store.get(connection.id);
    expect(stored?.lastStatus).toBe("ok");
    expect(stored?.lastCommitSha).toBe(firstCommit);
    expect(stored?.documentCount).toBe(3);
    expect(stored?.lastError).toBeUndefined();

    const recalled = await engine.recall({ scopeId, query: "zebrafish marker", k: 5 });
    expect(recalled.items.some((item) => item.content.includes("Zebrafish"))).toBe(true);

    const second = await syncGitConnection({
      engine,
      signer: human,
      store,
      connectionId: connection.id,
      reposDir,
      allowLocalRepo: true,
    });
    expect(second.commitSha).toBe(firstCommit);
    expect(second.filesIngested).toBe(0);
    expect(second.filesSkipped).toBe(3);
    expect(second.evidenceCount).toBe(0);
    expect(engine.listEvidence(scopeId).length).toBe(afterFirst.length);
    expect(store.get(connection.id)?.documentCount).toBe(3);
  });

  test("incremental sync replaces modified, forgets deleted and ingests added files", async () => {
    const repo = initRepo();
    writeFileSync(join(repo, "alpha.md"), ALPHA_V1, "utf8");
    writeFileSync(join(repo, "beta.md"), BETA_V1, "utf8");
    writeFileSync(join(repo, "gamma.md"), GAMMA_V1, "utf8");
    commit(repo, "one");

    const { engine, human, scopeId, store } = setup();
    const reposDir = tempDir("cortex-gh-repos-");
    const connection = store.create({
      scopeId,
      repoUrl: repo,
      branch: "main",
      allowLocalRepo: true,
    });
    const base = {
      engine,
      signer: human,
      store,
      connectionId: connection.id,
      reposDir,
      allowLocalRepo: true,
    };
    await syncGitConnection(base);
    expect(engine.listEvidence(scopeId).some((r) => r.content?.includes("Zebrafish"))).toBe(true);

    writeFileSync(
      join(repo, "alpha.md"),
      "# Alpha\n\nAlpha paragraph about lineage and graph conservation after the edit.\n",
      "utf8",
    );
    rmSync(join(repo, "beta.md"));
    writeFileSync(
      join(repo, "delta.md"),
      "# Delta\n\nDelta paragraph about tombstone retraction and forgetting.\n",
      "utf8",
    );
    const secondCommit = commit(repo, "two");

    const incremental = await syncGitConnection(base);
    expect(incremental.commitSha).toBe(secondCommit);
    expect(incremental.filesIngested).toBe(2);
    expect(incremental.filesSkipped).toBe(1);
    expect(incremental.filesForgotten).toBeGreaterThanOrEqual(1);

    const afterSecond = engine.listEvidence(scopeId);
    expect(afterSecond.some((r) => r.content?.includes("lineage and graph conservation"))).toBe(
      true,
    );
    expect(afterSecond.some((r) => r.content?.includes("Zebrafish"))).toBe(false);
    expect(afterSecond.some((r) => r.content?.includes("tombstone retraction"))).toBe(true);
    expect(afterSecond.some((r) => String(r.sourceUri).endsWith("/beta.md"))).toBe(false);
    expect(afterSecond.some((r) => String(r.sourceUri).endsWith("/alpha.md"))).toBe(true);

    expect(store.get(connection.id)?.documentCount).toBe(3);
    expect(store.get(connection.id)?.lastCommitSha).toBe(secondCommit);
    expect(store.get(connection.id)?.lastStatus).toBe("ok");

    const recallDeleted = await engine.recall({ scopeId, query: "zebrafish marker deleted", k: 5 });
    expect(recallDeleted.items.some((item) => item.content.includes("Zebrafish"))).toBe(false);
  });
});
