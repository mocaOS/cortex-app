/**
 * Wave 31 Slice 31H-2 — opt-in cold-repository auto-seed on `session_start`.
 *
 * The contract under test:
 *
 * - `autoSeedRepo` is strictly opt-in (`false` unless set),
 * - `session_start` never awaits the seed: it returns while the detached
 *   `GitFeeder` sync is still ingesting, and the ingested tracked files become
 *   recallable afterwards,
 * - both a regular checkout and a linked git worktree are detected by the
 *   subprocess-free layout probe,
 * - a warm repo (any active `git://<repo>/...` evidence) is skipped instead of
 *   re-ingested,
 * - a non-git directory is a silent no-op with zero errors.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type EvidenceRecord,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import {
  createCortexExtension,
  type CortexPiExtensionOptions,
} from "../src/extension.ts";

import type {
  AgentToolResult,
  CortexPiEventMap,
  ExtensionAPI,
  ExtensionContext,
  ExtensionFactory,
  ToolDefinition,
} from "../src/pi-types.ts";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

class FakePi implements ExtensionAPI {
  readonly tools = new Map<string, ToolDefinition>();
  private readonly handlers = new Map<keyof CortexPiEventMap, Handler[]>();

  on<K extends keyof CortexPiEventMap>(
    event: K,
    handler: (event: CortexPiEventMap[K], ctx: ExtensionContext) => unknown,
  ): () => void {
    const list = this.handlers.get(event) ?? [];
    const entry = handler as Handler;
    list.push(entry);
    this.handlers.set(event, list);
    return () => {
      const current = this.handlers.get(event);
      if (!current) return;
      const index = current.indexOf(entry);
      if (index >= 0) current.splice(index, 1);
    };
  }

  registerTool(definition: ToolDefinition): void {
    this.tools.set(definition.name, definition);
  }

  async emit<K extends keyof CortexPiEventMap>(
    event: K,
    payload: CortexPiEventMap[K],
  ): Promise<unknown> {
    let result: unknown;
    for (const handler of this.handlers.get(event) ?? []) {
      const value = await handler(payload, { cwd: process.cwd() });
      if (value !== undefined) result = value;
    }
    return result;
  }

  async callTool(
    name: string,
    params: Record<string, unknown>,
  ): Promise<AgentToolResult<Record<string, unknown>>> {
    const definition = this.tools.get(name);
    if (!definition) throw new Error(`tool ${name} is not registered`);
    return (await definition.execute(
      `${name}-call`,
      params,
      undefined,
      undefined,
      { cwd: process.cwd() },
    )) as AgentToolResult<Record<string, unknown>>;
  }
}

interface Harness {
  engine: CortexEngine;
  principal: PrincipalKeypair;
  pi: FakePi;
  factory: ExtensionFactory;
  logs: string[];
}

const cleanups: Array<() => void> = [];
const openEngines: CortexEngine[] = [];

afterEach(() => {
  while (openEngines.length > 0) {
    const engine = openEngines.pop();
    try {
      engine?.close();
    } catch {
      // already closed by an owned-engine shutdown
    }
  }
  while (cleanups.length > 0) (cleanups.pop() as () => void)();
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

function initRepo(root: string): void {
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "user.email", "tester@example.com"]);
  git(root, ["config", "user.name", "Tester"]);
  git(root, ["config", "commit.gpgsign", "false"]);
}

function commitAll(root: string, message: string): string {
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", message]);
  return git(root, ["rev-parse", "HEAD"]).trim();
}

function writeDoc(root: string, index: number, marker: string): void {
  writeFileSync(
    join(root, `doc-${index}.md`),
    `# Doc ${index}\n\n${marker} paragraph ${index} covers embeddings, retraction and lineage.\n`,
    "utf8",
  );
}

/** Create a real repository with `count` committed markdown files. */
function makeRepo(options: {
  count: number;
  marker: string;
  originUrl?: string;
}): string {
  const repo = tempDir("cortex-pi-autoseed-");
  initRepo(repo);
  if (options.originUrl) git(repo, ["remote", "add", "origin", options.originUrl]);
  for (let index = 0; index < options.count; index += 1) {
    writeDoc(repo, index, options.marker);
  }
  commitAll(repo, "seed");
  return repo;
}

function makeHarness(overrides: Partial<CortexPiExtensionOptions> = {}): Harness {
  const engine = overrides.engine ?? new CortexEngine({ dbPath: ":memory:" });
  openEngines.push(engine);
  const principal = overrides.principal ?? generateKeypair("pi:wave31-agent", "agent");
  const logs: string[] = [];
  const factory = createCortexExtension({
    engine,
    principal,
    logger: (message) => {
      logs.push(message);
    },
    ...overrides,
  });
  return { engine, principal, pi: new FakePi(), factory, logs };
}

async function start(harness: Harness): Promise<void> {
  await harness.factory(harness.pi);
  await harness.pi.emit("session_start", { reason: "startup" });
}

/** Settles the detached seed: shutdown awaits it before any engine close. */
async function shutdown(harness: Harness): Promise<void> {
  await harness.pi.emit("session_shutdown", { reason: "quit" });
}

function gitEvidence(engine: CortexEngine): EvidenceRecord[] {
  return engine
    .listEvidence(DEFAULT_PRIVATE_SCOPE_ID)
    .filter((evidence) => evidence.sourceClass === "git_commit");
}

function gitPaths(records: EvidenceRecord[]): Set<string> {
  const paths = new Set<string>();
  for (const record of records) {
    const metadata = (record.metadata ?? {}) as Record<string, unknown>;
    if (typeof metadata.gitPath === "string") paths.add(metadata.gitPath);
  }
  return paths;
}

/** Register the identity and private scope so evidence can be seeded first. */
function prime(engine: CortexEngine, principal: PrincipalKeypair): void {
  if (!engine.getPrincipal(principal.principalId)) engine.registerPrincipal(principal);
  if (!engine.getScope(DEFAULT_PRIVATE_SCOPE_ID)) {
    engine.createScope(
      { id: DEFAULT_PRIVATE_SCOPE_ID, name: "Private", kind: "private" },
      principal,
    );
  }
}

describe("opt-in default", () => {
  test("autoSeedRepo omitted never seeds a git repository", async () => {
    const repo = makeRepo({ count: 3, marker: "OPT_IN_DEFAULT_MARKER" });
    const harness = makeHarness({ cwd: repo });

    await start(harness);
    await shutdown(harness);

    expect(gitEvidence(harness.engine)).toHaveLength(0);
    expect(harness.logs.join("\n")).not.toContain("auto-seeded");
  });

  test("autoSeedRepo: false never seeds a git repository", async () => {
    const repo = makeRepo({ count: 3, marker: "OPT_IN_FALSE_MARKER" });
    const harness = makeHarness({ cwd: repo, autoSeedRepo: false });

    await start(harness);
    await shutdown(harness);

    expect(gitEvidence(harness.engine)).toHaveLength(0);
  });
});

describe("regular checkout auto-seed", () => {
  test("session_start returns before the seed and tracked files become recallable", async () => {
    const repo = makeRepo({ count: 20, marker: "AUTOSEED_CHECKOUT_TOKEN" });
    const repoName = basename(repo);
    const harness = makeHarness({ cwd: repo, autoSeedRepo: true });

    await start(harness);
    // Non-blocking: the detached sync cannot have finished while
    // `session_start` was awaited (each file costs a git spawn + ingest hop).
    const duringSessionStart = gitEvidence(harness.engine).length;

    // A second `session_start` on the same instance must not start a second seed.
    await harness.pi.emit("session_start", { reason: "reload" });

    await shutdown(harness);

    const seeded = gitEvidence(harness.engine);
    expect(seeded.length).toBeGreaterThan(0);
    expect(duringSessionStart).toBeLessThan(seeded.length);

    for (const record of seeded) {
      expect(String(record.sourceUri ?? "").startsWith(`git://${repoName}/`)).toBe(true);
      const metadata = (record.metadata ?? {}) as Record<string, unknown>;
      expect(metadata.gitRepo).toBe(repoName);
    }
    const paths = gitPaths(seeded);
    expect(paths.size).toBeGreaterThanOrEqual(20);

    const recalled = await harness.engine.recall({
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      query: "AUTOSEED_CHECKOUT_TOKEN embeddings",
      k: 5,
    });
    expect(recalled.items.some((item) => item.content.includes("AUTOSEED_CHECKOUT_TOKEN"))).toBe(
      true,
    );

    // Exactly one detached seed ran for this extension instance.
    const successes = harness.logs.filter((message) => message.includes("auto-seeded"));
    expect(successes).toHaveLength(1);
    expect(successes[0]).toContain(repoName);
  }, 30_000);
});

describe("linked worktree auto-seed", () => {
  test("a linked worktree is detected and seeded in the background", async () => {
    const main = makeRepo({ count: 2, marker: "AUTOSEED_MAIN_TOKEN" });
    const worktree = join(tempDir("cortex-pi-worktree-"), "linked");
    git(main, ["worktree", "add", "-q", "-b", "wave31", worktree]);
    for (let index = 0; index < 3; index += 1) {
      writeDoc(worktree, index + 100, "AUTOSEED_WORKTREE_TOKEN");
    }
    commitAll(worktree, "worktree seed");

    const repoName = basename(worktree);
    const harness = makeHarness({ cwd: worktree, autoSeedRepo: true });

    await start(harness);
    const duringSessionStart = gitEvidence(harness.engine).length;
    await shutdown(harness);

    const seeded = gitEvidence(harness.engine);
    expect(seeded.length).toBeGreaterThan(0);
    expect(duringSessionStart).toBeLessThan(seeded.length);
    for (const record of seeded) {
      expect(String(record.sourceUri ?? "").startsWith(`git://${repoName}/`)).toBe(true);
    }
    const paths = gitPaths(seeded);
    expect(paths.has("doc-100.md")).toBe(true);

    const recalled = await harness.engine.recall({
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      query: "AUTOSEED_WORKTREE_TOKEN lineage",
      k: 5,
    });
    expect(recalled.items.some((item) => item.content.includes("AUTOSEED_WORKTREE_TOKEN"))).toBe(
      true,
    );
  }, 30_000);
});

describe("repo naming", () => {
  test("the origin slug names the repo when one is configured", async () => {
    const repo = makeRepo({
      count: 2,
      marker: "AUTOSEED_SLUG_TOKEN",
      originUrl: "https://user:secret@github.com/acme/widgets.git",
    });
    const harness = makeHarness({ cwd: repo, autoSeedRepo: true });

    await start(harness);
    await shutdown(harness);

    const seeded = gitEvidence(harness.engine);
    expect(seeded.length).toBeGreaterThan(0);
    for (const record of seeded) {
      expect(String(record.sourceUri ?? "").startsWith("git://acme/widgets/")).toBe(true);
      const metadata = (record.metadata ?? {}) as Record<string, unknown>;
      expect(metadata.gitRepo).toBe("acme/widgets");
    }
  }, 30_000);
});

describe("warm repo", () => {
  test("existing git evidence skips the seed without re-ingesting", async () => {
    const repo = makeRepo({ count: 3, marker: "WARM_REPO_SKIPPED_MARKER" });
    const repoName = basename(repo);
    const harness = makeHarness({ cwd: repo, autoSeedRepo: true });

    prime(harness.engine, harness.principal);
    await harness.engine.recordEvidence(
      {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        content: "warm repo probe evidence",
        sourceClass: "git_commit",
        sourceUri: `git://${repoName}/doc-0.md`,
      },
      harness.principal,
    );

    await start(harness);
    await shutdown(harness);

    const seeded = gitEvidence(harness.engine);
    expect(seeded).toHaveLength(1);
    expect(String(seeded[0]?.sourceUri ?? "")).toBe(`git://${repoName}/doc-0.md`);
    const contents = seeded.map((record) => record.content).join("\n");
    expect(contents).not.toContain("WARM_REPO_SKIPPED_MARKER");
    expect(harness.logs.join("\n")).not.toContain("auto-seeded");
  });
});

describe("non-git directory", () => {
  test("a directory outside any repository is a silent no-op", async () => {
    const dir = tempDir("cortex-pi-no-git-");
    mkdirSync(join(dir, "nested"), { recursive: true });
    writeFileSync(join(dir, "nested", "doc.md"), "# Plain\n\nNot a repository.\n", "utf8");

    const harness = makeHarness({ cwd: dir, autoSeedRepo: true });
    await start(harness);
    await shutdown(harness);

    expect(gitEvidence(harness.engine)).toHaveLength(0);
    expect(harness.logs).toEqual([]);
  });
});

describe("include/exclude forwarding", () => {
  test("autoSeedInclude and autoSeedExclude filter the ingested files", async () => {
    const repo = makeRepo({ count: 6, marker: "AUTOSEED_FILTER_TOKEN" });
    const harness = makeHarness({
      cwd: repo,
      autoSeedRepo: true,
      autoSeedInclude: ["*.md"],
      autoSeedExclude: ["doc-5.md"],
    });

    await start(harness);
    await shutdown(harness);

    const seeded = gitEvidence(harness.engine);
    expect(seeded.length).toBeGreaterThan(0);
    const paths = gitPaths(seeded);
    expect(paths.has("doc-0.md")).toBe(true);
    expect(paths.has("doc-5.md")).toBe(false);
  }, 30_000);
});
