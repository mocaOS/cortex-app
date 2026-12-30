/**
 * Wave 114 p114-17 positive control — Claude Code mixed-hook cleanup.
 *
 * Drives the Claude Code adapter install commands through a full lifecycle:
 * install preActionGuard:true on settings whose PreToolUse matcher entry already
 * contains a user hook beside the exact Cortex PreToolUse hook, reinstall with
 * preActionGuard:false to surgically strip only Cortex hooks, reinstall with
 * preActionGuard:true, then CLI uninstallHarness("claude-code") to remove all
 * Cortex PreToolUse hooks while preserving the user hook and unrelated keys.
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
} from "../../adapters/claude-code/src/config.ts";
import { uninstallHarness } from "../src/installer.ts";

const CORTEX_PREACTION_FINGERPRINT = "preaction check --envelope";
const USER_SHARED_COMMAND = "node /home/user/tools/pre-tool-audit.js --mode strict";
const USER_BASH_COMMAND = "echo user-bash-hook";
const USER_PROMPT_COMMAND = "echo user-prompt-hook";

type JsonRecord = Record<string, unknown>;
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup !== undefined) cleanup();
  }
});

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readSettings(path: string): JsonRecord {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isRecord(parsed)) throw new Error("settings.json must be a JSON object");
  return parsed;
}

function writeSettings(path: string, value: JsonRecord): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function runHooksCommand(cwd: string, hooksCommand: string): void {
  const result = Bun.spawnSync(["sh", "-c", hooksCommand], { cwd });
  expect(result.exitCode).toBe(0);
}

function hookEntries(
  settings: JsonRecord,
  event: string,
): Array<{ group: JsonRecord; hooks: unknown[] }> {
  if (!isRecord(settings.hooks)) return [];
  const raw = settings.hooks[event];
  if (!Array.isArray(raw)) return [];
  const entries: Array<{ group: JsonRecord; hooks: unknown[] }> = [];
  for (const entry of raw) {
    if (!isRecord(entry) || !Array.isArray(entry.hooks)) continue;
    entries.push({ group: entry, hooks: entry.hooks });
  }
  return entries;
}

function allHookObjects(settings: JsonRecord): unknown[] {
  if (!isRecord(settings.hooks)) return [];
  const hooks: unknown[] = [];
  for (const value of Object.values(settings.hooks)) {
    if (!Array.isArray(value)) continue;
    for (const entry of value) {
      if (isRecord(entry) && Array.isArray(entry.hooks)) hooks.push(...entry.hooks);
    }
  }
  return hooks;
}

function isCortexPreToolUseHook(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    value.type === "command" &&
    typeof value.command === "string" &&
    value.command.includes(CORTEX_PREACTION_FINGERPRINT)
  );
}

function cortexPreToolUseHooks(settings: JsonRecord): unknown[] {
  return hookEntries(settings, "PreToolUse")
    .flatMap((entry) => entry.hooks)
    .filter(isCortexPreToolUseHook);
}

function findPreToolUseGroupWithCommand(
  settings: JsonRecord,
  command: string,
): JsonRecord | undefined {
  for (const entry of hookEntries(settings, "PreToolUse")) {
    if (
      entry.hooks.some(
        (hook) => isRecord(hook) && hook.command === command,
      )
    ) {
      return entry.group;
    }
  }
  return undefined;
}

function findUserPromptSubmitGroupWithCommand(
  settings: JsonRecord,
  command: string,
): JsonRecord | undefined {
  for (const entry of hookEntries(settings, "UserPromptSubmit")) {
    if (
      entry.hooks.some(
        (hook) => isRecord(hook) && hook.command === command,
      )
    ) {
      return entry.group;
    }
  }
  return undefined;
}

describe("p114-17 Claude Code mixed PreToolUse hook cleanup — positive", () => {
  test("install true -> reinstall false -> reinstall true -> uninstall preserves only user hooks and unrelated settings", () => {
    const settingsFixture = buildClaudeHooksSettings({ preActionGuard: true });
    const generatedGroup = settingsFixture.hooks.PreToolUse?.[0];
    const generatedHook = generatedGroup?.hooks[0];
    if (generatedHook === undefined) {
      throw new Error(
        "expected buildClaudeHooksSettings({preActionGuard:true}) to emit a PreToolUse hook",
      );
    }
    const cortexHook = clone(generatedHook) as unknown as JsonRecord;

    const userSharedHook: JsonRecord = {
      type: "command",
      command: USER_SHARED_COMMAND,
      timeout: 5,
      label: "user-shared-hook",
    };
    const userBashHook: JsonRecord = {
      type: "command",
      command: USER_BASH_COMMAND,
      timeout: 5,
    };
    const userPromptHook: JsonRecord = {
      type: "command",
      command: USER_PROMPT_COMMAND,
      timeout: 5,
    };
    const mixedGroup: JsonRecord = {
      matcher: ".*",
      customGroupKey: "keep-shared-entry",
      hooks: [userSharedHook, cortexHook],
    };
    const bashGroup: JsonRecord = {
      matcher: "Bash",
      hooks: [userBashHook],
    };
    const promptGroup: JsonRecord = {
      hooks: [userPromptHook],
    };
    const settings: JsonRecord = {
      theme: "solarized",
      permissions: { allow: ["Bash(git status)"] },
      env: { CORTEX_USER_FLAG: "keep" },
      custom: { nested: { keep: true }, list: [1, 2, 3] },
      unrelatedTopLevel: "keep-me",
      hooks: {
        PreToolUse: [mixedGroup, bashGroup],
        UserPromptSubmit: [promptGroup],
      },
    };

    const dir = tempDir("p114-17-claude-mixed-");
    mkdirSync(join(dir, ".claude"), { recursive: true });
    const settingsPath = join(dir, ".claude", "settings.json");
    writeSettings(settingsPath, settings);

    const expectedUnrelated = {
      theme: settings.theme,
      permissions: clone(settings.permissions),
      env: clone(settings.env),
      custom: clone(settings.custom),
      unrelatedTopLevel: settings.unrelatedTopLevel,
    };
    const assertUnrelatedIntact = (current: JsonRecord): void => {
      expect(current.theme).toEqual(expectedUnrelated.theme);
      expect(current.permissions).toEqual(expectedUnrelated.permissions);
      expect(current.env).toEqual(expectedUnrelated.env);
      expect(current.custom).toEqual(expectedUnrelated.custom);
      expect(current.unrelatedTopLevel).toEqual(expectedUnrelated.unrelatedTopLevel);
    };
    const assertUserHooksIntact = (current: JsonRecord): void => {
      const shared = findPreToolUseGroupWithCommand(current, USER_SHARED_COMMAND);
      expect(shared).toBeDefined();
      expect(shared?.matcher).toBe(".*");
      expect(shared?.customGroupKey).toBe("keep-shared-entry");
      const sharedHooks = Array.isArray(shared?.hooks) ? shared.hooks : [];
      expect(sharedHooks).toContainEqual(userSharedHook);
      const bash = findPreToolUseGroupWithCommand(current, USER_BASH_COMMAND);
      expect(bash).toEqual(bashGroup);
      const prompt = findUserPromptSubmitGroupWithCommand(
        current,
        USER_PROMPT_COMMAND,
      );
      expect(prompt).toEqual(promptGroup);
      assertUnrelatedIntact(current);
    };

    // 1. Install with preActionGuard:true on a settings file whose mixed
    // PreToolUse matcher entry already contains the user hook.
    const installTrue = buildClaudeInstallCommands({ preActionGuard: true });
    expect(installTrue.hooksCommand).toBeDefined();
    if (installTrue.hooksCommand === undefined) {
      throw new Error("expected preActionGuard:true to emit hooksCommand");
    }
    runHooksCommand(dir, installTrue.hooksCommand);
    const afterInstall = readSettings(settingsPath);
    assertUserHooksIntact(afterInstall);
    expect(cortexPreToolUseHooks(afterInstall).length).toBeGreaterThanOrEqual(1);

    // 2. Reinstall with preActionGuard:false: strip only Cortex PreToolUse
    // hooks from mixed entries, preserving the user hook 100%.
    const reinstallFalse = buildClaudeInstallCommands({ preActionGuard: false });
    expect(reinstallFalse.hooksCommand).toBeDefined();
    if (reinstallFalse.hooksCommand === undefined) {
      throw new Error("expected preActionGuard:false to emit hooksCommand");
    }
    runHooksCommand(dir, reinstallFalse.hooksCommand);
    const afterFalse = readSettings(settingsPath);
    expect(cortexPreToolUseHooks(afterFalse)).toEqual([]);
    expect(allHookObjects(afterFalse).some(isCortexPreToolUseHook)).toBe(false);
    expect(JSON.stringify(afterFalse.hooks ?? {})).not.toContain(
      CORTEX_PREACTION_FINGERPRINT,
    );
    const groupsAfterFalse = hookEntries(afterFalse, "PreToolUse").map(
      (entry) => entry.group,
    );
    expect(groupsAfterFalse).toEqual([
      {
        matcher: ".*",
        customGroupKey: "keep-shared-entry",
        hooks: [userSharedHook],
      },
      bashGroup,
    ]);
    const survivingShared = findPreToolUseGroupWithCommand(
      afterFalse,
      USER_SHARED_COMMAND,
    );
    expect(survivingShared).toEqual({
      matcher: ".*",
      customGroupKey: "keep-shared-entry",
      hooks: [userSharedHook],
    });
    expect(survivingShared?.hooks).toContainEqual(userSharedHook);
    assertUserHooksIntact(afterFalse);

    // 3. Reinstall with preActionGuard:true: Cortex hook comes back once and
    // user hooks/unrelated keys stay intact.
    const reinstallTrue = buildClaudeInstallCommands({ preActionGuard: true });
    expect(reinstallTrue.hooksCommand).toBeDefined();
    if (reinstallTrue.hooksCommand === undefined) {
      throw new Error("expected preActionGuard:true to emit hooksCommand");
    }
    runHooksCommand(dir, reinstallTrue.hooksCommand);
    const afterTrue = readSettings(settingsPath);
    const reinstalledCortexHooks = cortexPreToolUseHooks(afterTrue);
    expect(reinstalledCortexHooks).toHaveLength(1);
    const reinstalledHook = reinstalledCortexHooks[0];
    expect(
      isRecord(reinstalledHook) &&
        typeof reinstalledHook.command === "string" &&
        reinstalledHook.command.includes(CORTEX_PREACTION_FINGERPRINT),
    ).toBe(true);
    assertUserHooksIntact(afterTrue);

    // 4. Uninstall through the CLI installer: zero Cortex PreToolUse hooks
    // remain, while user hooks and unrelated keys stay intact.
    const reports = uninstallHarness("claude-code", {
      homeDir: dir,
      projectDir: dir,
    });
    expect(reports).toHaveLength(1);
    expect(reports[0]?.harness).toBe("claude-code");
    expect(reports[0]?.detected).toBe(true);
    expect(existsSync(settingsPath)).toBe(true);
    const afterUninstall = readSettings(settingsPath);
    expect(cortexPreToolUseHooks(afterUninstall)).toEqual([]);
    expect(allHookObjects(afterUninstall).some(isCortexPreToolUseHook)).toBe(false);
    expect(JSON.stringify(afterUninstall.hooks ?? {})).not.toContain(
      CORTEX_PREACTION_FINGERPRINT,
    );
    const finalPreToolUseGroups = hookEntries(afterUninstall, "PreToolUse").map(
      (entry) => entry.group,
    );
    expect(finalPreToolUseGroups).toEqual([
      {
        matcher: ".*",
        customGroupKey: "keep-shared-entry",
        hooks: [userSharedHook],
      },
      bashGroup,
    ]);
    const finalHooks = hookEntries(afterUninstall, "PreToolUse").flatMap(
      (entry) => entry.hooks,
    );
    expect(finalHooks).toHaveLength(2);
    expect(finalHooks).toContainEqual(userSharedHook);
    expect(finalHooks).toContainEqual(userBashHook);
    assertUserHooksIntact(afterUninstall);
  });
});
