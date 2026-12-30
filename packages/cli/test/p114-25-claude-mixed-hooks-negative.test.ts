/**
 * Wave 114 lane 1 — Claude Code mixed PreToolUse hook removal (negative).
 *
 * Counterexamples:
 * 1. The adapter revoke path (`buildClaudeInstallCommands({ preActionGuard: false })`)
 *    must strip only Cortex PreToolUse hooks from a matcher group whose hooks[]
 *    array is shared with a user hook, while preserving the user hook. A user
 *    PreToolUse hook whose command mentions "cortex" inside a non-Cortex script
 *    path must also survive.
 * 2. CLI `uninstallHarness("claude-code")` must apply the same per-hook rule to
 *    adversarial mixed settings: never delete user hooks, never leave a Cortex
 *    PreToolUse hook behind.
 *
 * Matched recovery controls prove standard standalone Cortex PreToolUse removal
 * (adapter) and standard install/uninstall hook cleanup (CLI) still work.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildClaudeHooksSettings,
  buildClaudeInstallCommands,
  type ClaudeHookCommand,
  type ClaudeHookMatcherGroup,
} from "../../adapters/claude-code/src/config.ts";
import { installHarness, uninstallHarness } from "../src/installer.ts";

const CORTEX_PREACTION_FINGERPRINT = "preaction check --envelope";

interface ClaudeSettings extends Record<string, unknown> {
  theme?: string;
  hooks?: Record<string, unknown>;
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) (cleanups.pop() as () => void)();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function readSettings(path: string): ClaudeSettings {
  return JSON.parse(readFileSync(path, "utf8")) as ClaudeSettings;
}

function writeSettings(path: string, value: ClaudeSettings): void {
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
}

function cortexPreActionParts(): {
  group: ClaudeHookMatcherGroup;
  hook: ClaudeHookCommand;
} {
  const settings = buildClaudeHooksSettings({ preActionGuard: true });
  const group = settings.hooks.PreToolUse?.[0];
  const hook = group?.hooks[0];
  if (group === undefined || hook === undefined) {
    throw new Error("expected buildClaudeHooksSettings to emit a PreToolUse hook");
  }
  return { group: structuredClone(group), hook: structuredClone(hook) };
}

function hookGroups(
  settings: ClaudeSettings,
  event: string,
): ClaudeHookMatcherGroup[] {
  const raw = settings.hooks?.[event];
  if (!Array.isArray(raw)) return [];
  return raw.filter((entry): entry is ClaudeHookMatcherGroup => {
    if (typeof entry !== "object" || entry === null) return false;
    return Array.isArray((entry as { hooks?: unknown }).hooks);
  });
}

function preToolUseHooks(settings: ClaudeSettings): ClaudeHookCommand[] {
  return hookGroups(settings, "PreToolUse").flatMap((group) => group.hooks);
}

function isCortexPreActionHook(candidate: unknown): boolean {
  if (typeof candidate !== "object" || candidate === null) return false;
  const hook = candidate as { type?: unknown; command?: unknown };
  return (
    hook.type === "command" &&
    typeof hook.command === "string" &&
    hook.command.includes(CORTEX_PREACTION_FINGERPRINT)
  );
}

function hasCortexPreActionHook(settings: ClaudeSettings): boolean {
  return Object.keys(settings.hooks ?? {}).some((event) =>
    hookGroups(settings, event).some((group) =>
      group.hooks.some(isCortexPreActionHook),
    ),
  );
}

function userSharedHook(): ClaudeHookCommand {
  return {
    type: "command",
    command: "node /home/user/tools/pre-tool-audit.js --mode strict",
    timeout: 5,
  };
}

function userCortexPathHook(): ClaudeHookCommand {
  return {
    type: "command",
    command: "node /home/user/tools/cortex-preflight/guard.js --event PreToolUse",
    timeout: 7,
  };
}

function adversarialPreToolUseGroups(): ClaudeHookMatcherGroup[] {
  const { hook: cortexHook } = cortexPreActionParts();
  return [
    {
      matcher: ".*",
      hooks: [userSharedHook(), cortexHook],
    },
    {
      matcher: "Bash",
      hooks: [userCortexPathHook()],
    },
  ];
}

function adversarialSettings(): ClaudeSettings {
  return {
    theme: "solarized",
    hooks: {
      PreToolUse: adversarialPreToolUseGroups(),
      UserPromptSubmit: [
        {
          hooks: [
            {
              type: "command",
              command: "echo user-prompt-hook",
              timeout: 5,
            },
          ],
        },
      ],
    },
  };
}

function assertAdversarialUserHooksPreserved(settings: ClaudeSettings): void {
  const hooks = preToolUseHooks(settings);
  expect(hooks).toContainEqual(userSharedHook());
  expect(hooks).toContainEqual(userCortexPathHook());
  const promptGroups = hookGroups(settings, "UserPromptSubmit");
  expect(
    promptGroups.some((group) =>
      group.hooks.some((hook) => hook.command === "echo user-prompt-hook"),
    ),
  ).toBe(true);
  expect(settings.theme).toBe("solarized");
}

function assertNoCortexPreActionHooks(settings: ClaudeSettings): void {
  expect(preToolUseHooks(settings).some(isCortexPreActionHook)).toBe(false);
  expect(hasCortexPreActionHook(settings)).toBe(false);
  expect(JSON.stringify(settings.hooks ?? {})).not.toContain(
    CORTEX_PREACTION_FINGERPRINT,
  );
}

describe("p114-25 Claude Code mixed PreToolUse hook removal — negative", () => {
  test("adapter preActionGuard:false strips Cortex hook from a shared hooks[] group and preserves user hooks", () => {
    const dir = tempDir("p114-25-adapter-");
    mkdirSync(join(dir, ".claude"), { recursive: true });
    const settingsPath = join(dir, ".claude", "settings.json");
    writeSettings(settingsPath, adversarialSettings());

    const install = buildClaudeInstallCommands({ preActionGuard: false });
    expect(install.hooksCommand).toBeDefined();
    const result = Bun.spawnSync(["sh", "-c", install.hooksCommand!], {
      cwd: dir,
    });
    expect(result.exitCode).toBe(0);

    const after = readSettings(settingsPath);
    assertAdversarialUserHooksPreserved(after);
    assertNoCortexPreActionHooks(after);
  });

  test("uninstallHarness(claude-code) strips Cortex hook from mixed settings and preserves user hooks", () => {
    const root = tempDir("p114-25-uninstall-");
    const homeDir = join(root, "home");
    const projectDir = join(root, "project");
    mkdirSync(join(homeDir, ".claude"), { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    const settingsPath = join(homeDir, ".claude", "settings.json");
    writeSettings(settingsPath, adversarialSettings());

    installHarness("claude-code", { homeDir, projectDir });
    const installed = readSettings(settingsPath);
    assertAdversarialUserHooksPreserved(installed);

    uninstallHarness("claude-code", { homeDir, projectDir });
    expect(existsSync(settingsPath)).toBe(true);
    const after = readSettings(settingsPath);
    assertAdversarialUserHooksPreserved(after);
    assertNoCortexPreActionHooks(after);
    expect(JSON.stringify(after.hooks ?? {})).not.toContain("cortex recall");
    expect(JSON.stringify(after.hooks ?? {})).not.toContain(
      "claude_code_compaction_checkpoint",
    );
  });

  test("matched recovery control: adapter removes a standalone Cortex PreToolUse group and keeps separate user groups", () => {
    const dir = tempDir("p114-25-adapter-control-");
    mkdirSync(join(dir, ".claude"), { recursive: true });
    const settingsPath = join(dir, ".claude", "settings.json");
    const { group: cortexGroup } = cortexPreActionParts();
    const userBashGroup: ClaudeHookMatcherGroup = {
      matcher: "Bash",
      hooks: [
        { type: "command", command: "echo user-bash-hook", timeout: 5 },
      ],
    };
    writeSettings(settingsPath, {
      theme: "solarized",
      hooks: {
        PreToolUse: [
          cortexGroup,
          userBashGroup,
          { matcher: "Edit", hooks: [userCortexPathHook()] },
        ],
      },
    });

    const install = buildClaudeInstallCommands({ preActionGuard: false });
    expect(install.hooksCommand).toBeDefined();
    const result = Bun.spawnSync(["sh", "-c", install.hooksCommand!], {
      cwd: dir,
    });
    expect(result.exitCode).toBe(0);

    const after = readSettings(settingsPath);
    const hooks = preToolUseHooks(after);
    expect(hooks.some(isCortexPreActionHook)).toBe(false);
    expect(hooks).toContainEqual(userBashGroup.hooks[0]!);
    expect(hooks).toContainEqual(userCortexPathHook());
    expect(after.theme).toBe("solarized");
    expect(
      hookGroups(after, "SessionStart").some((group) =>
        group.hooks.some((hook) => hook.command.includes("cortex recall")),
      ),
    ).toBe(true);
  });

  test("matched recovery control: install then uninstall removes managed Cortex hooks and preserves separate user PreToolUse hooks", () => {
    const root = tempDir("p114-25-uninstall-control-");
    const homeDir = join(root, "home");
    const projectDir = join(root, "project");
    mkdirSync(join(homeDir, ".claude"), { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    const settingsPath = join(homeDir, ".claude", "settings.json");
    const userBashGroup: ClaudeHookMatcherGroup = {
      matcher: "Bash",
      hooks: [
        { type: "command", command: "echo user-bash-hook", timeout: 5 },
      ],
    };
    writeSettings(settingsPath, {
      theme: "solarized",
      hooks: {
        PreToolUse: [
          userBashGroup,
          { matcher: "Edit", hooks: [userCortexPathHook()] },
        ],
      },
    });

    installHarness("claude-code", { homeDir, projectDir });
    const installed = readSettings(settingsPath);
    expect(
      hookGroups(installed, "SessionStart").some((group) =>
        group.hooks.some((hook) => hook.command.includes("cortex recall")),
      ),
    ).toBe(true);
    expect(preToolUseHooks(installed)).toContainEqual(userBashGroup.hooks[0]!);

    uninstallHarness("claude-code", { homeDir, projectDir });
    const after = readSettings(settingsPath);
    expect(after.theme).toBe("solarized");
    expect(preToolUseHooks(after)).toContainEqual(userBashGroup.hooks[0]!);
    expect(preToolUseHooks(after)).toContainEqual(userCortexPathHook());
    expect(hasCortexPreActionHook(after)).toBe(false);
    expect(JSON.stringify(after.hooks ?? {})).not.toContain("cortex recall");
    expect(JSON.stringify(after.hooks ?? {})).not.toContain(
      "claude_code_compaction_checkpoint",
    );
  });
});
