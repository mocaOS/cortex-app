/**
 * Wave 31 Slice 31A-3 — Multi-Forge Git (GitHub · GitLab · Gitea) parity.
 *
 * Pins the additive `git_connections` migration, vendor-aware sync (source URI
 * schemes, `sourceClass`, subgroup slugs, plain `http://` auth), exponential
 * failure backoff, Code-as-Graph routing, GitHub `.wiki.git` + GitLab/Gitea
 * REST wiki ingestion with clean retraction, killable/abortable git
 * subprocesses, and end-to-end token hygiene (record, SQLite, `.git/config`,
 * `.git/FETCH_HEAD`, error messages).
 *
 * Every test is hermetic: real local git repositories, injected `fetchImpl`
 * for the REST wiki endpoints, zero sockets.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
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

import { explainGitError } from "../src/git-providers/index.ts";
import {
  ACTIVE_GIT_SYNCS,
  GitConnectionStore,
  abortGitSync,
  gitBackoffMinutes,
  gitSubcommandOf,
  isGitSyncActive,
  repoSlugFromUrl,
  syncGitConnection,
  validateRepoUrl,
} from "../src/github-sync.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const [id, active] of ACTIVE_GIT_SYNCS) {
    active.controller.abort();
    ACTIVE_GIT_SYNCS.delete(id);
  }
  while (cleanups.length > 0) {
    (cleanups.pop() as () => void)();
  }
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
}

function setup() {
  const engine = new CortexEngine();
  cleanups.push(() => engine.close());
  const human = generateKeypair("human:git-forges", "human");
  engine.registerPrincipal(human);
  const store = new GitConnectionStore(engine.db, Buffer.from("test-master-key"));
  return { engine, human, scopeId: DEFAULT_PRIVATE_SCOPE_ID, store };
}

function initRepo(prefix: string): string {
  const repo = tempDir(prefix);
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.email", "tester@example.com"]);
  git(repo, ["config", "user.name", "Tester"]);
  git(repo, ["config", "commit.gpgsign", "false"]);
  return repo;
}

function write(repo: string, relPath: string, content: string): void {
  const absolute = join(repo, relPath);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content, "utf8");
}

function commitAll(repo: string, message: string): string {
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", message]);
  return git(repo, ["rev-parse", "HEAD"]).trim();
}

/** Clone a working repo into a bare origin so syncs can fetch from it. */
function bareClone(source: string, prefix: string): string {
  const dir = tempDir(prefix);
  rmSync(dir, { recursive: true, force: true });
  git(dirname(dir), ["clone", "--bare", "-q", source, dir]);
  return dir;
}

function metadata(record: EvidenceRecord): Record<string, unknown> {
  return (record.metadata ?? {}) as Record<string, unknown>;
}

function sourceUris(records: EvidenceRecord[]): string[] {
  return records.map((record) => String(record.sourceUri ?? ""));
}

/** Every `tombstones` row of the scope, in ledger order (`OB-09`). */
function tombstoneIds(engine: CortexEngine): string[] {
  return engine.db
    .prepare("SELECT id FROM tombstones ORDER BY seq")
    .all<{ id: string }>()
    .map((row) => row.id);
}

/** Number of hash-chained audit entries of one type. */
function auditEntryCount(engine: CortexEngine, entryType: string): number {
  const row = engine.db
    .prepare("SELECT COUNT(*) AS n FROM audit_log WHERE entry_type = ?")
    .get<{ n: number }>(entryType);
  return Number(row?.n ?? 0);
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function urlOf(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function headerOf(init: RequestInit | undefined, name: string): string | undefined {
  if (!init?.headers) return undefined;
  const headers = new Headers(init.headers);
  return headers.get(name) ?? undefined;
}

const DOC_A = "# Alpha\n\nAlpha paragraph about embeddings and vector search.\n";
const DOC_B = "# Beta\n\nBeta paragraph about tombstones and retraction.\n";

function repoWithDocs(prefix: string): string {
  const repo = initRepo(prefix);
  write(repo, "docs/alpha.md", DOC_A);
  write(repo, "docs/beta.md", DOC_B);
  commitAll(repo, "seed docs");
  return repo;
}

// ---------------------------------------------------------------------------
// Schema migration
// ---------------------------------------------------------------------------

describe("git-forges schema migration", () => {
  test("adds Wave 31 columns to an existing pre-Wave-31 git_connections table", () => {
    const engine = new CortexEngine();
    cleanups.push(() => engine.close());

    const before = engine.db
      .prepare("PRAGMA table_info(git_connections)")
      .all<{ name: string }>()
      .map((column) => column.name);
    // The core gateway created the old table: no Wave 31 columns yet.
    for (const column of [
      "vendor",
      "base_url",
      "wiki_enabled",
      "consecutive_failures",
      "next_sync_due",
      "token_last4",
    ]) {
      expect(before).not.toContain(column);
    }

    engine.db
      .prepare(
        `INSERT INTO git_connections
         (id, scope_id, name, repo_url, branch, globs_json, auto_sync_minutes,
          last_status, document_count, created_at)
         VALUES ('legacy', 'scope_legacy', 'Legacy', 'https://github.com/org/legacy.git',
                 'main', '["**/*.md"]', 0, 'idle', 0, 1)`,
      )
      .run();

    // Constructing the store migrates the old table in place.
    const store = new GitConnectionStore(engine.db, Buffer.from("migration-key"));

    const after = engine.db
      .prepare("PRAGMA table_info(git_connections)")
      .all<{ name: string }>()
      .map((column) => column.name);
    for (const column of [
      "vendor",
      "base_url",
      "wiki_enabled",
      "consecutive_failures",
      "next_sync_due",
      "token_last4",
    ]) {
      expect(after).toContain(column);
    }

    const legacy = store.get("legacy");
    expect(legacy).toBeDefined();
    expect(legacy?.vendor).toBe("github");
    expect(legacy?.wikiEnabled).toBe(false);
    expect(legacy?.consecutiveFailures).toBe(0);
    expect(legacy?.nextSyncDue).toBeUndefined();
    expect(legacy?.tokenLast4).toBeUndefined();
    expect(legacy?.baseUrl).toBeUndefined();
    expect(legacy?.repoUrl).toBe("https://github.com/org/legacy.git");

    // A second store on the same DB is a no-op migration.
    expect(() => new GitConnectionStore(engine.db, Buffer.from("migration-key"))).not.toThrow();
    expect(store.list("scope_legacy")).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Connection store
// ---------------------------------------------------------------------------

describe("git-forges connection store", () => {
  test("stores vendor, baseUrl, wiki flag and tokenLast4; filters by vendor", () => {
    const { engine, scopeId, store } = setup();
    const token = "glpat-ABCDEFGH12345678";

    const hub = store.create({
      scopeId,
      repoUrl: "https://github.com/acme/docs.git",
    });
    const lab = store.create({
      scopeId,
      repoUrl: "https://gitlab.example.org/acme/platform/core.git",
      baseUrl: "https://gitlab.example.org",
      token,
      autoSyncMinutes: 15,
      wikiEnabled: true,
    });
    const tea = store.create({
      scopeId,
      repoUrl: "https://gitea.example.org/owner/repo.git",
      vendor: "gitea",
    });

    // Vendor auto-detection + full subgroup namespaces.
    expect(hub.vendor).toBe("github");
    expect(hub.baseUrl).toBeUndefined();
    expect(lab.vendor).toBe("gitlab");
    expect(lab.baseUrl).toBe("https://gitlab.example.org");
    expect(lab.name).toBe("acme/platform/core");
    expect(lab.wikiEnabled).toBe(true);
    expect(lab.hasToken).toBe(true);
    expect(lab.tokenLast4).toBe(token.slice(-4));
    expect(tea.vendor).toBe("gitea");

    // Backwards-compatible list(scopeId) and the new filter object.
    expect(store.list(scopeId)).toHaveLength(3);
    expect(store.list("scope_other")).toHaveLength(0);
    expect(store.list({ scopeId })).toHaveLength(3);
    expect(store.list({ vendor: "gitlab" }).map((record) => record.id)).toEqual([lab.id]);
    expect(store.list({ scopeId, vendor: "gitea" }).map((record) => record.id)).toEqual([tea.id]);
    expect(store.list().map((record) => record.vendor).sort()).toEqual([
      "gitea",
      "github",
      "gitlab",
    ]);

    // Token hygiene: never in the record, never plaintext in SQLite.
    expect(JSON.stringify(store.get(lab.id))).not.toContain(token);
    expect(JSON.stringify(store.list())).not.toContain(token);
    const raw = engine.db
      .prepare("SELECT * FROM git_connections WHERE id = ?")
      .get<Record<string, unknown>>(lab.id) as Record<string, unknown>;
    expect(JSON.stringify(raw)).not.toContain(token);
    expect(raw.token_ciphertext).not.toBe(token);
    expect(raw.token_last4).toBe(token.slice(-4));
    expect(raw.vendor).toBe("gitlab");
    expect(raw.wiki_enabled).toBe(1);

    // Updates keep the schema additive: clearing the token clears the hint.
    const updated = store.update(lab.id, {
      baseUrl: null,
      wikiEnabled: false,
      token: null,
    });
    expect(updated?.baseUrl).toBeUndefined();
    expect(updated?.wikiEnabled).toBe(false);
    expect(updated?.hasToken).toBe(false);
    expect(updated?.tokenLast4).toBeUndefined();

    const retargeted = store.update(tea.id, {
      baseUrl: "https://gitea.example.org/git",
      wikiEnabled: true,
      token: "gto_short",
    });
    expect(retargeted?.baseUrl).toBe("https://gitea.example.org/git");
    expect(retargeted?.wikiEnabled).toBe(true);
    expect(retargeted?.tokenLast4).toBe("hort");
  });

  test("backs off exponentially, caps at 24h, resets on success and never schedules manual syncs", () => {
    const { engine, scopeId } = setup();
    const fixedNow = 1_700_000_000_000;
    let clock = fixedNow;
    const store = new GitConnectionStore(engine.db, Buffer.from("backoff-key"), () => clock);

    expect(gitBackoffMinutes(15, 1)).toBe(15);
    expect(gitBackoffMinutes(15, 2)).toBe(30);
    expect(gitBackoffMinutes(15, 3)).toBe(60);
    expect(gitBackoffMinutes(15, 20)).toBe(1440);
    expect(gitBackoffMinutes(1440, 4)).toBe(1440);
    expect(gitBackoffMinutes(60, 0)).toBe(60);
    // A 1-minute interval must still reach the 24h cap (exponent clamp 16).
    expect(gitBackoffMinutes(1, 10)).toBe(512);
    expect(gitBackoffMinutes(1, 12)).toBe(1440);
    expect(gitBackoffMinutes(1, 18)).toBe(1440);

    const scheduled = store.create({
      scopeId,
      repoUrl: "https://gitlab.example.org/team/service.git",
      baseUrl: "https://gitlab.example.org",
      autoSyncMinutes: 15,
      token: "glpat-backoff-123456",
    });
    const manual = store.create({
      scopeId,
      repoUrl: "https://github.com/acme/manual.git",
    });

    store.recordFailure(scheduled.id, "clone failed https://x-access-token:glpat-backoff-123456@host/x");
    let record = store.get(scheduled.id);
    expect(record?.lastStatus).toBe("error");
    expect(record?.consecutiveFailures).toBe(1);
    expect(record?.nextSyncDue).toBe(fixedNow + 15 * 60_000);
    expect(record?.lastError).not.toContain("glpat-backoff-123456");
    expect(String(record?.lastError)).not.toContain("x-access-token");
    expect(String(record?.lastError)).toContain("https://host/x");

    clock = fixedNow + 1_000;
    store.recordFailure(scheduled.id, "fetch failed");
    record = store.get(scheduled.id);
    expect(record?.consecutiveFailures).toBe(2);
    expect(record?.nextSyncDue).toBe(clock + 30 * 60_000);

    for (let attempt = 0; attempt < 12; attempt += 1) {
      store.recordFailure(scheduled.id, "boom");
    }
    record = store.get(scheduled.id);
    expect(record?.consecutiveFailures).toBe(14);
    expect(record?.nextSyncDue).toBe(clock + 1440 * 60_000);

    clock = fixedNow + 2_000;
    store.recordSuccess(scheduled.id, {
      commitSha: "abc123",
      syncedAt: clock,
      documentCount: 4,
    });
    record = store.get(scheduled.id);
    expect(record?.lastStatus).toBe("ok");
    expect(record?.consecutiveFailures).toBe(0);
    expect(record?.lastError).toBeUndefined();
    expect(record?.lastCommitSha).toBe("abc123");
    expect(record?.documentCount).toBe(4);
    expect(record?.nextSyncDue).toBe(clock + 15 * 60_000);

    // Manual (autoSyncMinutes 0) failures never schedule a retry.
    store.recordFailure(manual.id, "boom");
    expect(store.get(manual.id)?.consecutiveFailures).toBe(1);
    expect(store.get(manual.id)?.nextSyncDue).toBeUndefined();

    // `keepCommitSha: false` is the only path that clears the watermark.
    store.recordSuccess(manual.id, { commitSha: "manual-sha", syncedAt: clock, documentCount: 1 });
    store.recordFailure(manual.id, "boom", { keepCommitSha: false });
    expect(store.get(manual.id)?.lastCommitSha).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Vendor-aware sync
// ---------------------------------------------------------------------------

describe("git-forges vendor-aware sync", () => {
  test("preserves GitLab subgroups and routes source URIs / sourceClass by vendor", async () => {
    expect(repoSlugFromUrl("https://github.com/org/repo.git")).toBe("org/repo");
    expect(repoSlugFromUrl("https://github.com/org/repo/")).toBe("org/repo");
    expect(repoSlugFromUrl("file:///tmp/repo.git")).toBe("repo");
    expect(repoSlugFromUrl("https://gitlab.example.org/acme/platform/core.git")).toBe(
      "acme/platform/core",
    );
    expect(
      repoSlugFromUrl(
        "https://gitlab.example.org/gitlab/acme/repo.git",
        "https://gitlab.example.org/gitlab",
      ),
    ).toBe("acme/repo");

    const { engine, human, scopeId, store } = setup();
    const reposDir = tempDir("cortex-forge-repos-");
    const origin = bareClone(repoWithDocs("cortex-forge-src-"), "cortex-forge-origin-");

    const gitlab = store.create({
      scopeId,
      repoUrl: "https://gitlab.example.org/acme/platform/core.git",
      baseUrl: "https://gitlab.example.org",
    });
    const gitlabResult = await syncGitConnection({
      engine,
      signer: human,
      store,
      connectionId: gitlab.id,
      reposDir,
      allowLocalRepo: true,
      repoUrlOverride: origin,
    });
    expect(gitlabResult.filesIngested).toBe(2);

    const gitlabRecords = engine
      .listEvidence(scopeId)
      .filter((record) => record.sourceUri?.startsWith("gitlab://"));
    expect(gitlabRecords.length).toBeGreaterThan(0);
    for (const record of gitlabRecords) {
      expect(record.sourceUri).toStartWith("gitlab://acme/platform/core/");
      expect(record.sourceClass).toBe("gitlab");
      expect(metadata(record).vendor).toBe("gitlab");
    }
    expect(sourceUris(gitlabRecords)).toContain(
      "gitlab://acme/platform/core/docs/alpha.md",
    );

    const gitea = store.create({
      scopeId,
      repoUrl: "https://gitea.example.org/owner/repo.git",
      baseUrl: "https://gitea.example.org",
    });
    await syncGitConnection({
      engine,
      signer: human,
      store,
      connectionId: gitea.id,
      reposDir,
      allowLocalRepo: true,
      repoUrlOverride: origin,
    });
    const giteaRecords = engine
      .listEvidence(scopeId)
      .filter((record) => record.sourceUri?.startsWith("gitea://"));
    expect(giteaRecords.length).toBeGreaterThan(0);
    for (const record of giteaRecords) {
      expect(record.sourceUri).toStartWith("gitea://owner/repo/");
      expect(record.sourceClass).toBe("gitea");
    }

    // A local file:// origin keeps the historical `github://` shape.
    const localSlug = basename(origin);
    const github = store.create({
      scopeId,
      repoUrl: `file://${origin}`,
      allowLocalRepo: true,
    });
    expect(github.vendor).toBe("github");
    await syncGitConnection({
      engine,
      signer: human,
      store,
      connectionId: github.id,
      reposDir,
      allowLocalRepo: true,
    });
    const githubRecords = engine
      .listEvidence(scopeId)
      .filter((record) => record.sourceUri?.startsWith("github://"));
    expect(githubRecords.length).toBeGreaterThan(0);
    for (const record of githubRecords) {
      expect(record.sourceUri).toStartWith(`github://${localSlug}/`);
      expect(record.sourceClass).toBe("github");
    }
  });

  test("routes tracked .ts/.py files through Code-as-Graph and retracts stale symbols", async () => {
    const repo = initRepo("cortex-forge-code-");
    write(
      repo,
      "src/app.ts",
      `import { helper } from "./helper";\n\nexport function loadConfig(): number {\n  return helper();\n}\n\nexport function obsoleteSymbol(): number {\n  return 1;\n}\n`,
    );
    write(repo, "src/lib.py", `from pathlib import Path\n\ndef load(path):\n    return Path(path).read_text()\n`);
    write(repo, "README.md", "# Readme\n\nProse documentation only, no code symbols here.\n");
    commitAll(repo, "seed mixed tree");
    const origin = bareClone(repo, "cortex-forge-code-origin-");

    const { engine, human, scopeId, store } = setup();
    const reposDir = tempDir("cortex-forge-code-repos-");
    const connection = store.create({
      scopeId,
      repoUrl: "https://github.com/acme/code-docs.git",
      globs: ["**/*.ts", "**/*.py", "**/*.md"],
    });

    const base = {
      engine,
      signer: human,
      store,
      connectionId: connection.id,
      reposDir,
      allowLocalRepo: true,
      repoUrlOverride: origin,
    };
    const first = await syncGitConnection(base);
    expect(first.filesIngested).toBe(3);

    const records = engine.listEvidence(scopeId);
    const ts = records.filter((record) => String(record.sourceUri).endsWith("/src/app.ts"));
    const py = records.filter((record) => String(record.sourceUri).endsWith("/src/lib.py"));
    const readme = records.filter((record) => String(record.sourceUri).endsWith("/README.md"));
    expect(ts.length).toBeGreaterThan(0);
    expect(py.length).toBeGreaterThan(0);
    expect(readme.length).toBeGreaterThan(0);

    for (const record of ts) {
      expect(metadata(record).codeLanguage).toBe("typescript");
      expect(Number(metadata(record).codeSymbolCount)).toBeGreaterThan(0);
      expect(Number(metadata(record).codeEdgeCount)).toBeGreaterThan(0);
      expect(Number(metadata(record).codeImportCount)).toBeGreaterThanOrEqual(1);
      expect(metadata(record).vendor).toBe("github");
    }
    expect(ts.some((record) => String(record.content).includes("loadConfig"))).toBe(true);
    expect(ts.some((record) => String(record.content).includes("./helper#helper"))).toBe(true);
    for (const record of py) {
      expect(metadata(record).codeLanguage).toBe("python");
      expect(Number(metadata(record).codeSymbolCount)).toBeGreaterThan(0);
    }
    for (const record of readme) {
      expect(metadata(record).codeLanguage).toBeUndefined();
    }
    expect(readme.some((record) => String(record.content).includes("Prose documentation"))).toBe(
      true,
    );

    // Incremental: rename a symbol → old chunks retract, new ones land.
    const obsoleteRecords = ts.filter((record) =>
      String(record.content).includes("obsoleteSymbol"),
    );
    expect(obsoleteRecords.length).toBeGreaterThan(0);
    write(
      repo,
      "src/app.ts",
      `import { helper } from "./helper";\n\nexport function loadConfig(): number {\n  return helper();\n}\n\nexport function renamedSymbol(): number {\n  return 2;\n}\n`,
    );
    commitAll(repo, "rename symbol");
    git(repo, ["push", "-q", "--force", origin, "main"]);

    const second = await syncGitConnection(base);
    expect(second.filesIngested).toBe(1);
    for (const record of obsoleteRecords) {
      expect(engine.getEvidence(record.id)?.status).toBe("retracted");
    }
    const after = engine
      .listEvidence(scopeId)
      .filter((record) => String(record.sourceUri).endsWith("/src/app.ts"));
    expect(after.some((record) => String(record.content).includes("obsoleteSymbol"))).toBe(false);
    expect(after.some((record) => String(record.content).includes("renamedSymbol"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Wikis
// ---------------------------------------------------------------------------

describe("git-forges wiki ingestion", () => {
  test("clones a GitHub .wiki.git, skips unchanged pages and retracts deleted ones", async () => {
    const mainRepo = initRepo("cortex-forge-wiki-main-");
    write(mainRepo, "README.md", "# Readme\n\nMain tree prose stays available.\n");
    commitAll(mainRepo, "main tree");

    const wikiRepo = initRepo("cortex-forge-wiki-remote-");
    write(wikiRepo, "Home.md", "# Home\n\nWelcome to the wiki home page.\n");
    write(wikiRepo, "Guides/Setup.md", "# Setup\n\nInstall the thing step by step.\n");
    commitAll(wikiRepo, "wiki seed");

    const { engine, human, scopeId, store } = setup();
    const reposDir = tempDir("cortex-forge-wiki-repos-");
    const slug = basename(mainRepo);
    const connection = store.create({
      scopeId,
      repoUrl: mainRepo,
      allowLocalRepo: true,
      wikiEnabled: true,
    });
    const base = {
      engine,
      signer: human,
      store,
      connectionId: connection.id,
      reposDir,
      allowLocalRepo: true,
      wikiRepoUrlOverride: wikiRepo,
    };

    const first = await syncGitConnection(base);
    expect(first.wikiPagesIngested).toBe(2);

    const afterFirst = engine.listEvidence(scopeId);
    const uris = sourceUris(afterFirst);
    expect(uris).toContain(`github://${slug}/README.md`);
    expect(uris).toContain(`github://${slug}/wiki/Home.md`);
    expect(uris).toContain(`github://${slug}/wiki/Guides/Setup.md`);
    const wikiRecords = afterFirst.filter((record) =>
      String(record.sourceUri).startsWith(`github://${slug}/wiki/`),
    );
    for (const record of wikiRecords) {
      expect(metadata(record).wiki).toBe(true);
      expect(String(metadata(record).fileSha)).toStartWith("wiki:");
    }

    // Re-sync: wiki pages unchanged → zero new pages, main tree unchanged.
    const second = await syncGitConnection(base);
    expect(second.wikiPagesIngested).toBe(0);
    expect(second.filesIngested).toBe(0);
    expect(second.filesSkipped).toBe(1);
    expect(engine.listEvidence(scopeId).length).toBe(afterFirst.length);

    // Delete a wiki page upstream → only that page retracts.
    rmSync(join(wikiRepo, "Guides/Setup.md"));
    commitAll(wikiRepo, "drop setup page");
    const third = await syncGitConnection(base);
    expect(third.wikiPagesIngested).toBe(0);

    const afterThird = sourceUris(engine.listEvidence(scopeId));
    expect(afterThird).not.toContain(`github://${slug}/wiki/Guides/Setup.md`);
    expect(afterThird).toContain(`github://${slug}/wiki/Home.md`);
    expect(afterThird).toContain(`github://${slug}/README.md`);
    expect(store.get(connection.id)?.lastStatus).toBe("ok");
  });

  test("syncs GitLab wiki pages over REST with incremental skip and retraction", async () => {
    const origin = bareClone(repoWithDocs("cortex-forge-glwiki-src-"), "cortex-forge-glwiki-origin-");
    const { engine, human, scopeId, store } = setup();
    const reposDir = tempDir("cortex-forge-glwiki-repos-");
    const token = "glpat-wiki-secret-9876";

    let pages = [
      { slug: "home", title: "Home", content: "# Home\n\nGitLab wiki home.\n" },
      { slug: "runbooks/deploy", title: "Deploy", content: "# Deploy\n\nShip it carefully.\n" },
    ];
    const calls: Array<{ url: string; method: string; authorization?: string }> = [];
    const fetchImpl = (async (
      input: Parameters<typeof fetch>[0],
      init?: RequestInit,
    ): Promise<Response> => {
      const url = urlOf(input);
      calls.push({
        url,
        method: (init?.method ?? "GET").toUpperCase(),
        authorization: headerOf(init, "authorization"),
      });
      return json(pages);
    }) as typeof fetch;

    const connection = store.create({
      scopeId,
      repoUrl: "https://gitlab.example.org/acme/platform/core.git",
      baseUrl: "https://gitlab.example.org",
      token,
      wikiEnabled: true,
    });

    const base = {
      engine,
      signer: human,
      store,
      connectionId: connection.id,
      reposDir,
      allowLocalRepo: true,
      repoUrlOverride: origin,
      fetchImpl,
    };
    const first = await syncGitConnection(base);
    expect(first.wikiPagesIngested).toBe(2);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls[0]?.url).toContain(
      "/api/v4/projects/acme%2Fplatform%2Fcore/wikis?with_content=true",
    );
    expect(calls[0]?.authorization).toBe(`Bearer ${token}`);

    const uris = sourceUris(engine.listEvidence(scopeId));
    expect(uris).toContain("gitlab://acme/platform/core/wiki/home.md");
    expect(uris).toContain("gitlab://acme/platform/core/wiki/runbooks/deploy.md");
    expect(uris).toContain("gitlab://acme/platform/core/docs/alpha.md");

    // Incremental skip: unchanged pages are not re-written.
    const second = await syncGitConnection(base);
    expect(second.wikiPagesIngested).toBe(0);
    expect(engine.listEvidence(scopeId).length).toBe(uris.length);

    // Remove a page upstream → it retracts, main tree files survive.
    pages = [
      { slug: "home", title: "Home", content: "# Home\n\nGitLab wiki home.\n" },
    ];
    const third = await syncGitConnection(base);
    expect(third.wikiPagesIngested).toBe(0);
    const after = sourceUris(engine.listEvidence(scopeId));
    expect(after).not.toContain("gitlab://acme/platform/core/wiki/runbooks/deploy.md");
    expect(after).toContain("gitlab://acme/platform/core/wiki/home.md");
    expect(after).toContain("gitlab://acme/platform/core/docs/alpha.md");
  });

  test("syncs Gitea wiki pages (base64 content) and retracts deleted pages", async () => {
    const origin = bareClone(
      repoWithDocs("cortex-forge-teawiki-src-"),
      "cortex-forge-teawiki-origin-",
    );
    const { engine, human, scopeId, store } = setup();
    const reposDir = tempDir("cortex-forge-teawiki-repos-");
    const token = "gto_wiki_secret_1234";

    let titles = ["Home", "Setup"];
    const calls: Array<{ url: string; authorization?: string }> = [];
    const pageContent: Record<string, string> = {
      Home: "# Home\n\nGitea wiki home page.\n",
      Setup: "# Setup\n\nGitea wiki setup steps.\n",
    };
    const fetchImpl = (async (
      input: Parameters<typeof fetch>[0],
      init?: RequestInit,
    ): Promise<Response> => {
      const url = urlOf(input);
      calls.push({ url, authorization: headerOf(init, "authorization") });
      if (url.includes("/wiki/pages")) {
        return json(titles.map((title) => ({ title })));
      }
      const match = url.match(/\/wiki\/page\/([^?]+)/);
      const title = match ? decodeURIComponent(match[1] ?? "") : "";
      return json({
        title,
        sub_url: title,
        content_base64: Buffer.from(pageContent[title] ?? "", "utf8").toString("base64"),
      });
    }) as typeof fetch;

    const connection = store.create({
      scopeId,
      repoUrl: "https://gitea.example.org/owner/repo.git",
      baseUrl: "https://gitea.example.org",
      token,
      wikiEnabled: true,
    });
    const base = {
      engine,
      signer: human,
      store,
      connectionId: connection.id,
      reposDir,
      allowLocalRepo: true,
      repoUrlOverride: origin,
      fetchImpl,
    };

    const first = await syncGitConnection(base);
    expect(first.wikiPagesIngested).toBe(2);
    expect(calls.some((call) => call.url.includes("/api/v1/repos/owner/repo/wiki/pages"))).toBe(
      true,
    );
    expect(calls[0]?.authorization).toBe(`token ${token}`);

    const uris = sourceUris(engine.listEvidence(scopeId));
    expect(uris).toContain("gitea://owner/repo/wiki/Home.md");
    expect(uris).toContain("gitea://owner/repo/wiki/Setup.md");
    expect(uris).toContain("gitea://owner/repo/docs/alpha.md");

    const second = await syncGitConnection(base);
    expect(second.wikiPagesIngested).toBe(0);
    expect(engine.listEvidence(scopeId).length).toBe(uris.length);

    titles = ["Home"];
    const third = await syncGitConnection(base);
    expect(third.wikiPagesIngested).toBe(0);
    const after = sourceUris(engine.listEvidence(scopeId));
    expect(after).not.toContain("gitea://owner/repo/wiki/Setup.md");
    expect(after).toContain("gitea://owner/repo/wiki/Home.md");
    expect(after).toContain("gitea://owner/repo/docs/alpha.md");
  });
});

// ---------------------------------------------------------------------------
// Abort / unlock
// ---------------------------------------------------------------------------

function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const tick = (): void => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() - startedAt > timeoutMs) {
        reject(new Error("timed out waiting for condition"));
        return;
      }
      setTimeout(tick, 10);
    };
    tick();
  });
}

describe("git-forges abort and unlock", () => {
  test("abortGitSync unlocks an in-flight sync, keeps the watermark and allows an immediate retry", async () => {
    const origin = bareClone(
      repoWithDocs("cortex-forge-abort-src-"),
      "cortex-forge-abort-origin-",
    );
    const { engine, human, scopeId, store } = setup();
    const reposDir = tempDir("cortex-forge-abort-repos-");

    let releaseWiki: ((response: Response) => void) | null = null;
    let hang = true;
    const fetchImpl = ((input: Parameters<typeof fetch>[0]) => {
      if (!hang) return Promise.resolve(json([]));
      void input;
      return new Promise<Response>((resolve) => {
        releaseWiki = resolve;
      });
    }) as typeof fetch;

    const connection = store.create({
      scopeId,
      repoUrl: "https://gitlab.example.org/acme/platform/core.git",
      baseUrl: "https://gitlab.example.org",
      wikiEnabled: true,
    });
    const options = {
      engine,
      signer: human,
      store,
      connectionId: connection.id,
      reposDir,
      allowLocalRepo: true,
      repoUrlOverride: origin,
      fetchImpl,
    };

    const inFlight = syncGitConnection(options);
    await waitFor(() => releaseWiki !== null);
    expect(isGitSyncActive(connection.id)).toBe(true);

    // A concurrent sync is a clean conflict, not a corrupt clone.
    const conflict = await syncGitConnection(options)
      .then(() => undefined)
      .catch((error: unknown) => error);
    expect(conflict).toBeInstanceOf(Error);
    expect(String((conflict as Error).message)).toContain(
      "A sync is already running for this connection",
    );

    expect(abortGitSync(connection.id, store)).toBe(true);
    expect(isGitSyncActive(connection.id)).toBe(false);
    expect(store.get(connection.id)?.lastStatus).toBe("error");
    expect(store.get(connection.id)?.lastError).toBe("Sync aborted");
    expect(store.get(connection.id)?.lastCommitSha).toBeUndefined();

    // Unblock the hung REST call: the aborted run unwinds without success.
    hang = false;
    (releaseWiki as ((response: Response) => void) | null)?.(json([]));
    await inFlight.catch(() => undefined);
    expect(store.get(connection.id)?.lastStatus).toBe("error");
    expect(store.get(connection.id)?.lastCommitSha).toBeUndefined();

    // Immediate retry succeeds and advances the watermark.
    const retry = await syncGitConnection({
      ...options,
      fetchImpl: (async () => json([])) as unknown as typeof fetch,
    });
    expect(retry.commitSha.length).toBeGreaterThan(0);
    expect(store.get(connection.id)?.lastStatus).toBe("ok");
    expect(store.get(connection.id)?.lastCommitSha).toBe(
      git(origin, ["rev-parse", "main"]).trim(),
    );

    // A crashed run leaves `syncing` behind; abortGitSync unlocks that row too.
    store.markStatus(connection.id, "syncing");
    expect(isGitSyncActive(connection.id)).toBe(false);
    expect(abortGitSync(connection.id, store)).toBe(true);
    expect(store.get(connection.id)?.lastStatus).toBe("error");
    expect(store.get(connection.id)?.lastError).toBe("Sync aborted");
    expect(abortGitSync("gitc_not_active")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Token hygiene and git diagnostics
// ---------------------------------------------------------------------------

describe("git-forges token hygiene", () => {
  test("never persists or echoes a token and names the failing git subcommand", async () => {
    const { engine, human, scopeId, store } = setup();
    const token = "ghp_supersecretToken1234567890";
    const reposDir = tempDir("cortex-forge-hygiene-repos-");

    expect(
      gitSubcommandOf([
        "-c",
        "http.extraHeader=Authorization: Basic abc",
        "-C",
        "/tmp/repo",
        "fetch",
        "--depth",
        "1",
      ]),
    ).toBe("fetch");
    expect(
      gitSubcommandOf([
        "-c",
        "http.extraHeader=Authorization: Basic abc",
        "clone",
        "--depth",
        "1",
        "--",
        "https://github.com/acme/private.git",
        "/tmp/repo",
      ]),
    ).toBe("clone");

    const connection = store.create({
      scopeId,
      repoUrl: "https://github.com/acme/private.git",
      token,
      autoSyncMinutes: 30,
      allowLocalRepo: true,
    });
    expect(connection.tokenLast4).toBe(token.slice(-4));
    expect(JSON.stringify(connection)).not.toContain(token);

    // A failed clone is diagnosed as `git clone failed` and never echoes the token.
    const missing = join(tempDir("cortex-forge-hygiene-empty-"), "missing.git");
    const failure = await syncGitConnection({
      engine,
      signer: human,
      store,
      connectionId: connection.id,
      reposDir,
      allowLocalRepo: true,
      repoUrlOverride: missing,
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect(String((failure as Error).message)).toContain("git clone failed");
    expect(String((failure as Error).message)).not.toContain(token);
    const failedRecord = store.get(connection.id);
    expect(failedRecord?.lastStatus).toBe("error");
    expect(failedRecord?.consecutiveFailures).toBe(1);
    expect(failedRecord?.lastError).toBeDefined();
    expect(String(failedRecord?.lastError)).not.toContain(token);
    expect(failedRecord?.nextSyncDue).toBeDefined();

    const rawRows = engine.db
      .prepare("SELECT * FROM git_connections")
      .all<Record<string, unknown>>();
    expect(JSON.stringify(rawRows)).not.toContain(token);
    expect(JSON.stringify(store.list())).not.toContain(token);
    expect(JSON.stringify(store.get(connection.id))).not.toContain(token);
    expect(store.decryptTokenFor(connection.id)).toBe(token);

    // A successful sync leaves no token in `.git/config` or `.git/FETCH_HEAD`.
    const origin = bareClone(
      repoWithDocs("cortex-forge-hygiene-src-"),
      "cortex-forge-hygiene-origin-",
    );
    const clean = store.create({
      scopeId,
      repoUrl: "https://github.com/acme/private.git",
      token,
      allowLocalRepo: true,
    });
    const base = {
      engine,
      signer: human,
      store,
      connectionId: clean.id,
      reposDir,
      allowLocalRepo: true,
      repoUrlOverride: origin,
    };
    await syncGitConnection(base);
    await syncGitConnection(base);

    const repoDir = join(reposDir, clean.id);
    expect(existsSync(join(repoDir, ".git", "config"))).toBe(true);
    const config = readFileSync(join(repoDir, ".git", "config"), "utf8");
    expect(config).not.toContain(token);
    expect(existsSync(join(repoDir, ".git", "FETCH_HEAD"))).toBe(false);
    expect(JSON.stringify(engine.listEvidence(scopeId))).not.toContain(token);

    // `explainGitError` diagnoses clone AND fetch credential failures.
    expect(
      explainGitError(
        "git fetch failed: fatal: Authentication failed for 'https://x-access-token:***@github.com/acme/private.git/'",
      ).title,
    ).toContain("rejected the git clone credential");
    expect(
      explainGitError("git clone failed: fatal: Authentication failed for 'https://host/x.git'").title,
    ).toContain("rejected the git clone credential");
  });
});

// ---------------------------------------------------------------------------
// Review regressions: abort isolation, wiki partitioning, exact retraction,
// diff-based chunk updates and URL credential rejection.
// ---------------------------------------------------------------------------

describe("git-forges review regressions", () => {
  test("rejects URL-embedded credentials in repoUrl", () => {
    expect(() => validateRepoUrl("https://user:pass@github.com/org/repo.git")).toThrow(
      /must not embed credentials/,
    );
    expect(() => validateRepoUrl("http://token@gitlab.example.org/acme/repo.git")).toThrow(
      /must not embed credentials/,
    );
    expect(validateRepoUrl("https://github.com/org/repo.git")).toBe(
      "https://github.com/org/repo.git",
    );
  });

  test("a stale aborted run never clobbers a newer retry or writes ghost wiki evidence", async () => {
    const origin = bareClone(
      repoWithDocs("cortex-forge-stale-src-"),
      "cortex-forge-stale-origin-",
    );
    const { engine, human, scopeId, store } = setup();
    const reposDir = tempDir("cortex-forge-stale-repos-");

    let releaseWiki: ((response: Response) => void) | null = null;
    let hang = true;
    const hangingFetch = ((input: Parameters<typeof fetch>[0]) => {
      if (!hang) return Promise.resolve(json([]));
      void input;
      return new Promise<Response>((resolve) => {
        releaseWiki = resolve;
      });
    }) as typeof fetch;

    const connection = store.create({
      scopeId,
      repoUrl: "https://gitlab.example.org/acme/platform/core.git",
      baseUrl: "https://gitlab.example.org",
      wikiEnabled: true,
    });
    const options = {
      engine,
      signer: human,
      store,
      connectionId: connection.id,
      reposDir,
      allowLocalRepo: true,
      repoUrlOverride: origin,
      fetchImpl: hangingFetch,
    };

    const stale = syncGitConnection(options);
    await waitFor(() => releaseWiki !== null);
    expect(isGitSyncActive(connection.id)).toBe(true);
    expect(abortGitSync(connection.id, store)).toBe(true);

    // The retry runs to completion while the stale promise is still hung.
    const retry = await syncGitConnection({
      ...options,
      fetchImpl: (async () => json([])) as unknown as typeof fetch,
    });
    expect(retry.commitSha.length).toBeGreaterThan(0);
    expect(store.get(connection.id)?.lastStatus).toBe("ok");
    const retriedSha = store.get(connection.id)?.lastCommitSha;
    expect(retriedSha).toBeDefined();

    // Now let the stale, aborted run unwind with a REAL wiki page: aborting
    // must prevent that ghost page from ever being written.
    hang = false;
    (releaseWiki as ((response: Response) => void) | null)?.(
      json([
        {
          slug: "ghost",
          title: "Ghost",
          content: "Ghost page that must never persist after abort.",
        },
      ]),
    );
    await stale.catch(() => undefined);

    // F2: the stale run's catch must not overwrite the newer retry's row.
    const final = store.get(connection.id);
    expect(final?.lastStatus).toBe("ok");
    expect(final?.lastError).toBeUndefined();
    expect(final?.lastCommitSha).toBe(retriedSha);

    // F1: the aborted run must not have written the ghost wiki page.
    const wikiEvidence = engine
      .listEvidence(scopeId)
      .filter((record) => metadata(record).wiki === true);
    expect(wikiEvidence).toHaveLength(0);
    const uris = sourceUris(engine.listEvidence(scopeId));
    expect(uris.some((uri) => uri.includes("/wiki/"))).toBe(false);
    expect(uris.some((uri) => uri.includes("ghost"))).toBe(false);
  });

  test("a tracked wiki/note.md survives wiki sync whether wikiEnabled is off or on", async () => {
    const repo = initRepo("cortex-forge-partition-");
    write(repo, "README.md", "# Readme\n\nMain tree prose.\n");
    write(repo, "wiki/note.md", "# Note\n\nA real tracked main-tree wiki note.\n");
    commitAll(repo, "seed main tree with wiki/ folder");
    const origin = bareClone(repo, "cortex-forge-partition-origin-");

    const { engine, human, scopeId, store } = setup();
    const reposDir = tempDir("cortex-forge-partition-repos-");
    const mainUri = "gitlab://acme/platform/core/wiki/note.md";

    // (a) wiki disabled: `wiki/note.md` is ordinary main-tree evidence.
    const off = store.create({
      scopeId,
      repoUrl: "https://gitlab.example.org/acme/platform/core.git",
      baseUrl: "https://gitlab.example.org",
    });
    await syncGitConnection({
      engine,
      signer: human,
      store,
      connectionId: off.id,
      reposDir,
      allowLocalRepo: true,
      repoUrlOverride: origin,
    });
    expect(sourceUris(engine.listEvidence(scopeId))).toContain(mainUri);
    expect(
      engine.listEvidence(scopeId).filter((record) => metadata(record).wiki === true),
    ).toHaveLength(0);

    // (b) wiki enabled with an EMPTY wiki: the wiki orphan sweep must not
    // retract the main-tree `wiki/note.md` file.
    const on = store.create({
      scopeId,
      repoUrl: "https://gitlab.example.org/acme/platform/core.git",
      baseUrl: "https://gitlab.example.org",
      wikiEnabled: true,
    });
    const result = await syncGitConnection({
      engine,
      signer: human,
      store,
      connectionId: on.id,
      reposDir,
      allowLocalRepo: true,
      repoUrlOverride: origin,
      fetchImpl: (async () => json([])) as unknown as typeof fetch,
    });
    expect(result.wikiPagesIngested).toBe(0);
    expect(sourceUris(engine.listEvidence(scopeId))).toContain(mainUri);
    expect(
      engine.listEvidence(scopeId).filter((record) => metadata(record).wiki === true),
    ).toHaveLength(0);

    // Rewriting a different file must not clobber the main-tree wiki page.
    write(repo, "README.md", "# Readme\n\nRewritten.\n");
    commitAll(repo, "rewrite readme");
    git(repo, ["push", "-q", "--force", origin, "main"]);
    await syncGitConnection({
      engine,
      signer: human,
      store,
      connectionId: on.id,
      reposDir,
      allowLocalRepo: true,
      repoUrlOverride: origin,
      fetchImpl: (async () => json([])) as unknown as typeof fetch,
    });
    expect(sourceUris(engine.listEvidence(scopeId))).toContain(mainUri);
  });

  test("deleting docs/api.md retracts exactly it and keeps docs/api.md.txt", async () => {
    const repo = initRepo("cortex-forge-exact-");
    write(repo, "docs/api.md", "# API\n\nMarkdown API documentation.\n");
    write(repo, "docs/api.md.txt", "Plain text sibling that must survive.\n");
    commitAll(repo, "seed siblings");
    const origin = bareClone(repo, "cortex-forge-exact-origin-");

    const { engine, human, scopeId, store } = setup();
    const reposDir = tempDir("cortex-forge-exact-repos-");
    const connection = store.create({
      scopeId,
      repoUrl: "https://github.com/acme/exact-docs.git",
      globs: ["**/*.md", "**/*.txt"],
    });
    const base = {
      engine,
      signer: human,
      store,
      connectionId: connection.id,
      reposDir,
      allowLocalRepo: true,
      repoUrlOverride: origin,
    };
    await syncGitConnection(base);
    const before = sourceUris(engine.listEvidence(scopeId));
    expect(before).toContain("github://acme/exact-docs/docs/api.md");
    expect(before).toContain("github://acme/exact-docs/docs/api.md.txt");

    rmSync(join(repo, "docs/api.md"));
    commitAll(repo, "delete api.md");
    git(repo, ["push", "-q", "--force", origin, "main"]);
    await syncGitConnection(base);

    const after = sourceUris(engine.listEvidence(scopeId));
    expect(after).not.toContain("github://acme/exact-docs/docs/api.md");
    expect(after).toContain("github://acme/exact-docs/docs/api.md.txt");
  });

  test("a multi-chunk edit keeps unchanged sections active, recallable and un-tombstoned", async () => {
    const repo = initRepo("cortex-forge-diff-");
    const guide = (operate: string): string =>
      `# Guide\n\n## Install\n\nInstall paragraph about embeddings and vector search in the alpha guide.\n\n## Operate\n\n${operate}\n`;
    write(
      repo,
      "guide.md",
      guide("Operate paragraph about lineage and graph conservation before the edit."),
    );
    commitAll(repo, "seed guide");
    const origin = bareClone(repo, "cortex-forge-diff-origin-");

    const { engine, human, scopeId, store } = setup();
    const reposDir = tempDir("cortex-forge-diff-repos-");
    const connection = store.create({
      scopeId,
      repoUrl: "https://github.com/acme/guide.git",
    });
    const base = {
      engine,
      signer: human,
      store,
      connectionId: connection.id,
      reposDir,
      allowLocalRepo: true,
      repoUrlOverride: origin,
    };
    await syncGitConnection(base);

    const uri = "github://acme/guide/guide.md";
    const first = engine.listEvidenceBySource(scopeId, uri, 500);
    const installChunk = first.find((record) =>
      String(record.content).includes("Install paragraph about embeddings"),
    );
    const operateChunk = first.find((record) =>
      String(record.content).includes("lineage and graph conservation"),
    );
    expect(installChunk).toBeDefined();
    expect(operateChunk).toBeDefined();

    write(
      repo,
      "guide.md",
      guide("Operate paragraph about tombstone retraction after the edit."),
    );
    commitAll(repo, "edit operate section");
    git(repo, ["push", "-q", "--force", origin, "main"]);
    const second = await syncGitConnection(base);
    expect(second.filesIngested).toBe(1);

    const after = engine.listEvidenceBySource(scopeId, uri, 500);
    // Unchanged section: same evidence row, never forgotten/re-tombstoned.
    expect(after.map((record) => record.id)).toContain(installChunk!.id);
    expect(engine.getEvidence(installChunk!.id)?.status).toBe("active");
    // Pathological content-churn check: exactly one install chunk remains.
    expect(
      after.filter((record) => String(record.content).includes("Install paragraph")).length,
    ).toBe(1);
    // Removed section retracts; new section lands.
    expect(engine.getEvidence(operateChunk!.id)?.status).toBe("retracted");
    expect(after.some((record) => String(record.content).includes("tombstone retraction"))).toBe(
      true,
    );

    const recalled = await engine.recall({ scopeId, query: "embeddings vector search", k: 10 });
    expect(
      recalled.items.some((item) => String(item.sourceUri ?? "").endsWith("/guide.md")),
    ).toBe(true);

    // Re-sync is a clean skip (no tombstone blocking, no churn).
    const third = await syncGitConnection(base);
    expect(third.filesIngested).toBe(0);
    expect(third.filesSkipped).toBe(1);
    expect(engine.listEvidenceBySource(scopeId, uri, 500).map((record) => record.id)).toEqual(
      after.map((record) => record.id),
    );
  });

  test("a partial edit followed by a revert restores v1 instead of skipping on a stale fileSha", async () => {
    const repo = initRepo("cortex-forge-revert-");
    const V1_OPERATE =
      "Operate paragraph about lineage and graph conservation before the edit.";
    const V2_OPERATE = "Operate paragraph about tombstone retraction after the edit.";
    const guide = (operate: string): string =>
      `# Guide\n\n## Install\n\nInstall paragraph about embeddings and vector search in the alpha guide.\n\n## Operate\n\n${operate}\n`;
    write(repo, "guide.md", guide(V1_OPERATE));
    commitAll(repo, "v1");
    const origin = bareClone(repo, "cortex-forge-revert-origin-");

    const { engine, human, scopeId, store } = setup();
    const reposDir = tempDir("cortex-forge-revert-repos-");
    const connection = store.create({
      scopeId,
      repoUrl: "https://github.com/acme/revert-guide.git",
    });
    const base = {
      engine,
      signer: human,
      store,
      connectionId: connection.id,
      reposDir,
      allowLocalRepo: true,
      repoUrlOverride: origin,
    };
    const uri = "github://acme/revert-guide/guide.md";
    await syncGitConnection(base);
    expect(
      engine
        .listEvidenceBySource(scopeId, uri, 500)
        .some((record) => String(record.content).includes(V1_OPERATE)),
    ).toBe(true);

    // v2: a PARTIAL edit (only the Operate section changes; Install retains v1).
    write(repo, "guide.md", guide(V2_OPERATE));
    commitAll(repo, "v2");
    git(repo, ["push", "-q", "--force", origin, "main"]);
    const edited = await syncGitConnection(base);
    expect(edited.filesIngested).toBe(1);
    expect(edited.filesForgotten).toBe(1);
    // Supersession is an EDIT marker, not a ban: replacing v1's chunk writes
    // ZERO `tombstones` rows (`OB-09` immutable rejection ledger), which is
    // exactly what makes the v1 revert below possible.
    expect(tombstoneIds(engine)).toHaveLength(0);
    expect(auditEntryCount(engine, "evidence.supersede")).toBeGreaterThan(0);
    expect(auditEntryCount(engine, "forget")).toBe(0);
    const v2Records = engine.listEvidenceBySource(scopeId, uri, 500);
    expect(v2Records.some((record) => String(record.content).includes(V2_OPERATE))).toBe(true);
    expect(v2Records.some((record) => String(record.content).includes(V1_OPERATE))).toBe(false);

    // v2 unchanged: a real skip with zero DB writes.
    const skipped = await syncGitConnection(base);
    expect(skipped.filesIngested).toBe(0);
    expect(skipped.filesSkipped).toBe(1);
    expect(skipped.evidenceCount).toBe(0);
    expect(skipped.filesForgotten).toBe(0);
    expect(engine.listEvidenceBySource(scopeId, uri, 500).map((record) => record.id)).toEqual(
      v2Records.map((record) => record.id),
    );

    // Revert to v1 verbatim. The retained Install chunk still carries v1's
    // fileSha, so a naive "any prior sha matches" short-circuit would leave
    // the v2 Operate section in place.
    write(repo, "guide.md", guide(V1_OPERATE));
    commitAll(repo, "revert to v1");
    git(repo, ["push", "-q", "--force", origin, "main"]);
    const reverted = await syncGitConnection(base);
    expect(reverted.filesIngested).toBe(1);
    expect(reverted.filesSkipped).toBe(0);

    const after = engine.listEvidenceBySource(scopeId, uri, 500);
    expect(after.some((record) => String(record.content).includes(V1_OPERATE))).toBe(true);
    expect(after.some((record) => String(record.content).includes(V2_OPERATE))).toBe(false);
    expect(
      after.filter((record) => String(record.content).includes("Install paragraph")).length,
    ).toBe(1);
    for (const record of after) {
      expect(metadata(record).fileChunkCount).toBe(2);
    }

    // The reverted v1 text is fully recallable; the v2 section is not.
    const v1Recall = await engine.recall({
      scopeId,
      query: "lineage graph conservation",
      k: 10,
    });
    expect(
      v1Recall.items.some((item) => String(item.content).includes("lineage and graph conservation")),
    ).toBe(true);
    const v2Recall = await engine.recall({
      scopeId,
      query: "tombstone retraction after the edit",
      k: 10,
    });
    expect(
      v2Recall.items.some((item) => String(item.content).includes(V2_OPERATE)),
    ).toBe(false);
  });

  test("an explicit OB-09 forget is never resurrected by a git revert and no tombstone is ever deleted", async () => {
    const repo = initRepo("cortex-forge-ob09-");
    const V1_TEXT = "Operate paragraph about a revoked secret in the alpha guide.";
    const V2_TEXT = "Operate paragraph about the public replacement in the alpha guide.";
    const guide = (operate: string): string =>
      `# Guide\n\n## Install\n\nInstall paragraph about embeddings and vector search in the alpha guide.\n\n## Operate\n\n${operate}\n`;
    write(repo, "guide.md", guide(V1_TEXT));
    commitAll(repo, "v1");
    const origin = bareClone(repo, "cortex-forge-ob09-origin-");

    const { engine, human, scopeId, store } = setup();
    const reposDir = tempDir("cortex-forge-ob09-repos-");
    const connection = store.create({
      scopeId,
      repoUrl: "https://github.com/acme/ob09-guide.git",
    });
    const base = {
      engine,
      signer: human,
      store,
      connectionId: connection.id,
      reposDir,
      allowLocalRepo: true,
      repoUrlOverride: origin,
    };
    const uri = "github://acme/ob09-guide/guide.md";
    await syncGitConnection(base);

    const v1Chunk = engine
      .listEvidenceBySource(scopeId, uri, 500)
      .find((record) => String(record.content).includes(V1_TEXT));
    expect(v1Chunk).toBeDefined();
    expect(tombstoneIds(engine)).toHaveLength(0);

    // A human bans exactly that text: `forget({ value })` is a PERMANENT
    // value-keyed tombstone (`OB-09`), unlike a git edit's supersession.
    engine.forget(
      { scopeId, value: String(v1Chunk!.content), reason: "revoked by operator" },
      human,
    );
    const banned = tombstoneIds(engine);
    expect(banned).toHaveLength(1);

    // v2 edit: the superseded v1 chunk writes no tombstone and deletes none.
    write(repo, "guide.md", guide(V2_TEXT));
    commitAll(repo, "v2");
    git(repo, ["push", "-q", "--force", origin, "main"]);
    await syncGitConnection(base);
    expect(tombstoneIds(engine)).toEqual(banned);
    expect(
      engine
        .listEvidenceBySource(scopeId, uri, 500)
        .some((record) => String(record.content).includes(V2_TEXT)),
    ).toBe(true);

    // Revert to v1 verbatim: the sync must NOT resurrect the banned text and
    // must NOT delete the tombstone that blocks it.
    write(repo, "guide.md", guide(V1_TEXT));
    commitAll(repo, "revert to v1");
    git(repo, ["push", "-q", "--force", origin, "main"]);
    await syncGitConnection(base);

    const after = engine.listEvidenceBySource(scopeId, uri, 500);
    expect(after.some((record) => String(record.content).includes(V1_TEXT))).toBe(false);
    expect(after.some((record) => String(record.content).includes(V2_TEXT))).toBe(false);
    // `OB-09` invariant: the ledger is append-only — every row that existed
    // still exists, and the count never shrinks.
    const final = tombstoneIds(engine);
    expect(final.length).toBeGreaterThanOrEqual(banned.length);
    for (const id of banned) expect(final).toContain(id);

    // The ban is still enforced by the engine itself, not just by the sync.
    const blocked = await engine.recordEvidenceBatch(
      [
        {
          scopeId,
          content: String(v1Chunk!.content),
          sourceUri: uri,
          sourceClass: "github",
        },
      ],
      human,
    );
    expect(blocked.records).toHaveLength(0);
    expect(blocked.blocked).toHaveLength(1);
    expect(blocked.blocked[0]?.tombstoneId).toBe(banned[0]!);
  });
});
