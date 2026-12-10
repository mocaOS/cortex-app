/**
 * Wave 31 slice 31H-3 — opt-in cold-repo auto-seed for the OpenCode adapter.
 *
 * Every test drives the real filesystem: a real `git init` repository (or a
 * linked `git worktree`), the real `GitFeeder`, and a real `CortexEngine`. The
 * only injected pieces are the engine (in-memory where possible) and the
 * signing principal.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";
import { detectGitRepoLayout } from "@mocaos/cortex-feeders";

import {
  createOpenCodeCortexPlugin,
  type OpenCodeCortexPlugin,
  type OpenCodeCortexPluginOptions,
} from "../src/index.ts";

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
  while (cleanups.length > 0) {
    (cleanups.pop() as () => void)();
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function initRepo(repo: string, options: { origin?: string } = {}): void {
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.email", "tester@example.com"]);
  git(repo, ["config", "user.name", "Tester"]);
  git(repo, ["config", "commit.gpgsign", "false"]);
  if (options.origin) git(repo, ["remote", "add", "origin", options.origin]);
}

function commitFile(repo: string, path: string, content: string, message = "seed"): void {
  const absolute = join(repo, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content, "utf8");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", message]);
}

interface Harness {
  engine: CortexEngine;
  principal: PrincipalKeypair;
  plugin: OpenCodeCortexPlugin;
  warnings: string[];
}

function makeHarness(overrides: Partial<OpenCodeCortexPluginOptions> = {}): Harness {
  const engine = overrides.engine ?? new CortexEngine({ dbPath: ":memory:" });
  openEngines.push(engine);
  const principal = overrides.principal ?? generateKeypair("opencode:autoseed-agent", "agent");
  const warnings: string[] = [];
  const plugin = createOpenCodeCortexPlugin({
    engine,
    principal,
    logger: (message) => warnings.push(message),
    ...overrides,
  });
  return { engine, principal, plugin, warnings };
}

async function waitFor(
  condition: () => boolean,
  label: string,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((settle) => setTimeout(settle, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function activeEvidence(engine: CortexEngine) {
  return engine.listEvidence(DEFAULT_PRIVATE_SCOPE_ID);
}

describe("opencode cold-repo auto-seed is strictly opt-in", () => {
  test("autoSeedRepo defaults to false: nothing is detected, scheduled or written", async () => {
    const repo = tempDir("cortex-opencode-autoseed-off-");
    initRepo(repo);
    commitFile(repo, "docs/notes.md", "# Notes\n\nKubernetes canary rollout notes.\n");

    const byDefault = makeHarness({ cwd: repo });
    expect(byDefault.plugin.sessionStart).toBeDefined();
    expect(await byDefault.plugin.sessionStart({ cwd: repo })).toEqual({
      seeded: false,
      scheduled: false,
    });

    const explicitOff = makeHarness({ cwd: repo, autoSeedRepo: false });
    expect(await explicitOff.plugin.sessionStart({ cwd: repo })).toEqual({
      seeded: false,
      scheduled: false,
    });

    // Even a prompt does not wake the detector when the option is off.
    expect(
      await byDefault.plugin.prompt({ prompt: "kubernetes canary rollout" }),
    ).toBeUndefined();

    await new Promise((settle) => setTimeout(settle, 150));
    expect(activeEvidence(byDefault.engine)).toHaveLength(0);
    expect(activeEvidence(explicitOff.engine)).toHaveLength(0);
    expect(byDefault.warnings).toEqual([]);
    expect(explicitOff.warnings).toEqual([]);
  });
});

describe("opencode cold-repo auto-seed on sessionStart", () => {
  test("seeds a cold repository detached from the session start call", async () => {
    const repo = tempDir("cortex-opencode-autoseed-cold-");
    initRepo(repo);
    commitFile(
      repo,
      "docs/architecture.md",
      "# Architecture\n\nThe Orion gateway uses a Kubernetes canary rollout for every deploy.\n",
    );

    const harness = makeHarness({ cwd: repo, autoSeedRepo: true });
    const result = await harness.plugin.sessionStart({ cwd: repo, sessionID: "ses_autoseed" });

    expect(result.seeded).toBe(false);
    expect(result.scheduled).toBe(true);
    expect(result.alreadyWarm).toBeUndefined();
    expect(result.repoRoot).toBe(resolve(repo));
    expect(result.repoName).toBe(basename(resolve(repo)));
    expect(result.isWorktree).toBe(false);

    // Detached: the sync must not have run before sessionStart resolved.
    expect(activeEvidence(harness.engine)).toHaveLength(0);

    await waitFor(
      () =>
        activeEvidence(harness.engine).some((record) =>
          String(record.content ?? "").includes("Kubernetes canary rollout"),
        ),
      "background git evidence",
    );
    const evidence = activeEvidence(harness.engine);
    expect(evidence.length).toBeGreaterThan(0);
    for (const record of evidence) {
      expect(record.sourceClass).toBe("git_commit");
      expect(String(record.sourceUri).startsWith(`git://${result.repoName}/`)).toBe(true);
    }

    const recall = await harness.engine.recall({
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      query: "kubernetes canary rollout orion",
      k: 5,
    });
    expect(
      recall.items.some((item) => item.content.includes("Kubernetes canary rollout")),
    ).toBe(true);

    // One-shot: a second session start never schedules again, even cold→warm.
    expect(await harness.plugin.sessionStart({ cwd: repo })).toEqual({
      seeded: false,
      scheduled: false,
    });
    expect(harness.warnings).toEqual([]);
  });

  test("seeds a linked git worktree", async () => {
    const root = tempDir("cortex-opencode-autoseed-wt-");
    const main = join(root, "main");
    const worktree = join(root, "feature-wt");
    mkdirSync(main, { recursive: true });
    initRepo(main);
    commitFile(main, "docs/main.md", "# Main\n\nBase branch notes.\n");
    git(main, ["worktree", "add", "-q", "-b", "feature", worktree]);
    commitFile(
      worktree,
      "docs/worktree.md",
      "# Worktree\n\nLinked worktree notes about the Vega canary rollout.\n",
    );

    const harness = makeHarness({ cwd: worktree, autoSeedRepo: true });
    const result = await harness.plugin.sessionStart({ cwd: worktree });

    expect(result.seeded).toBe(false);
    expect(result.scheduled).toBe(true);
    expect(result.isWorktree).toBe(true);
    expect(result.repoRoot).toBe(resolve(worktree));
    expect(result.repoName).toBe(basename(resolve(worktree)));

    await waitFor(
      () =>
        activeEvidence(harness.engine).some((record) =>
          String(record.sourceUri).endsWith("/docs/worktree.md"),
        ),
      "worktree git evidence",
    );
    const evidence = activeEvidence(harness.engine);
    expect(
      evidence.some((record) => String(record.sourceUri).endsWith("/docs/worktree.md")),
    ).toBe(true);
    for (const record of evidence) {
      expect(String(record.sourceUri).startsWith(`git://${result.repoName}/`)).toBe(true);
    }

    const recall = await harness.engine.recall({
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      query: "vega canary rollout",
      k: 5,
    });
    expect(recall.items.some((item) => item.content.includes("Vega canary rollout"))).toBe(true);
  });

  test("skips seeding when the scope is already warm", async () => {
    const repo = tempDir("cortex-opencode-autoseed-warm-");
    initRepo(repo, { origin: "git@github.com:acme/widgets.git" });
    commitFile(repo, "src/app.ts", "export const canary = 'warm';\n");

    const harness = makeHarness({ cwd: repo, autoSeedRepo: true });
    harness.engine.registerPrincipal(harness.principal);
    await harness.engine.recordEvidence(
      {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        content: "Warm repo evidence recorded by an earlier live GitFeeder sync.",
        sourceClass: "git_commit",
        sourceUri: "git://acme/widgets/src/app.ts",
      },
      harness.principal,
    );

    const result = await harness.plugin.sessionStart({ cwd: repo });

    expect(result.seeded).toBe(false);
    expect(result.scheduled).toBe(false);
    expect(result.alreadyWarm).toBe(true);
    expect(result.repoRoot).toBe(resolve(repo));
    // repoName prefers the origin slug over the directory basename.
    expect(result.repoName).toBe("acme/widgets");

    await new Promise((settle) => setTimeout(settle, 200));
    expect(activeEvidence(harness.engine)).toHaveLength(1);
    expect(harness.warnings).toEqual([]);
  });

  test("honors autoSeedInclude globs", async () => {
    const repo = tempDir("cortex-opencode-autoseed-globs-");
    initRepo(repo);
    commitFile(repo, "docs/only-docs.md", "# Docs\n\nDocs-only paragraph.\n");
    commitFile(repo, "src/only-src.md", "# Src\n\nSource-only paragraph about the Lyra rollout.\n");

    const harness = makeHarness({
      cwd: repo,
      autoSeedRepo: true,
      autoSeedInclude: ["src/**/*.md"],
    });
    const result = await harness.plugin.sessionStart({ cwd: repo });
    expect(result.scheduled).toBe(true);

    await waitFor(
      () =>
        activeEvidence(harness.engine).some((record) =>
          String(record.sourceUri).endsWith("/src/only-src.md"),
        ),
      "include-filtered git evidence",
    );
    const evidence = activeEvidence(harness.engine);
    expect(evidence.length).toBeGreaterThan(0);
    for (const record of evidence) {
      expect(String(record.sourceUri).endsWith("/src/only-src.md")).toBe(true);
    }
    expect(harness.warnings).toEqual([]);
  });
});

describe("opencode cold-repo auto-seed fallbacks and lifecycle", () => {
  test("the first prompt seeds when sessionStart was never called", async () => {
    const repo = tempDir("cortex-opencode-autoseed-prompt-");
    initRepo(repo);
    commitFile(
      repo,
      "notes/orion.md",
      "# Orion\n\nOrion deploys go through the Kubernetes canary pipeline.\n",
    );

    const harness = makeHarness({ cwd: repo, autoSeedRepo: true });
    const first = await harness.plugin.prompt({
      sessionID: "ses_autoseed",
      prompt: "how do orion deploys roll out?",
    });
    // Nothing known yet — the seed is detached, so the turn abstains honestly.
    expect(first).toBeUndefined();

    await waitFor(
      () => activeEvidence(harness.engine).length > 0,
      "prompt-triggered auto-seed",
    );

    const second = await harness.plugin.prompt({
      sessionID: "ses_autoseed",
      prompt: "how do orion deploys roll out?",
    });
    expect(second).toBeDefined();
    expect(second?.instruction).toBe(false);
    expect(second?.context).toContain("Kubernetes canary pipeline");
    expect(harness.warnings).toEqual([]);
  });

  test("a non-git directory returns cleanly", async () => {
    const dir = tempDir("cortex-opencode-autoseed-plain-");
    writeFileSync(join(dir, "notes.md"), "# Plain directory\n\nNo repository here.\n");
    expect(detectGitRepoLayout(dir)).toBeUndefined();

    const harness = makeHarness({ cwd: dir, autoSeedRepo: true });
    expect(await harness.plugin.sessionStart({ cwd: dir })).toEqual({
      seeded: false,
      scheduled: false,
    });

    await new Promise((settle) => setTimeout(settle, 150));
    expect(activeEvidence(harness.engine)).toHaveLength(0);
    expect(harness.warnings).toEqual([]);
  });

  test("shutdown during an in-flight seed leaves no unhandled rejection", async () => {
    const repo = tempDir("cortex-opencode-autoseed-shutdown-");
    initRepo(repo);
    for (let index = 0; index < 5; index += 1) {
      commitFile(
        repo,
        `docs/file-${index}.md`,
        `# File ${index}\n\nShutdown race content number ${index}.\n`,
      );
    }

    const stateDir = tempDir("cortex-opencode-autoseed-db-");
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown): void => {
      rejections.push(reason);
    };
    process.on("unhandledRejection", onRejection);
    try {
      const plugin = createOpenCodeCortexPlugin({
        dbPath: join(stateDir, "scope.db"),
        cwd: stateDir,
        principal: generateKeypair("opencode:autoseed-owned", "agent"),
        autoSeedRepo: true,
        logger: () => {},
      });

      const result = await plugin.sessionStart({ cwd: repo });
      expect(result.scheduled).toBe(true);

      // Shut down immediately; an owned engine closes while the seed may still
      // be in flight. Failures must be caught and logged, never unhandled.
      await plugin.shutdown({ reason: "quit" });
      await new Promise((settle) => setTimeout(settle, 750));
      expect(rejections).toEqual([]);

      expect(await plugin.sessionStart({ cwd: repo })).toEqual({
        seeded: false,
        scheduled: false,
      });
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });
});
