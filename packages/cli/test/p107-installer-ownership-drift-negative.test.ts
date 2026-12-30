/**
 * Wave 107 p107-26 — ownership drift and user-hook preservation (negative).
 *
 * Two discriminating counterexamples with matched recovery controls:
 * 1. A user-authored hook whose command mentions `cortex recall` must survive
 *    install + uninstall untouched. installer.ts currently classifies ANY hook
 *    command containing `\bcortex (recall|record)\b` as Cortex-owned and
 *    deletes it on uninstall (isCortexHookGroup, broad regex).
 * 2. After `install` (setup --apply), if the user manually edits a Cortex-owned
 *    file/fragment, `uninstall` must report drift and REFUSE to overwrite or
 *    delete the modified content. installer.ts currently strips/removes it
 *    silently with no drift report.
 *
 * Recovery controls prove the harness distinguishes the bugs from clean paths:
 * - a user hook containing the word "cortex" but not a Cortex-owned command
 *   survives, while real installed Cortex hooks are removed;
 * - an unmodified install uninstalls cleanly and preserves unrelated user keys;
 * - p96 applyManagedUndo already keeps a user hook that mentions cortex recall
 *   because it uses explicit managed markers (regression guard).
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
import { installHarness, uninstallHarness } from "../src/installer.ts";
import { applyManagedUndo } from "../src/p96-setup-plan.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) (cleanups.pop() as () => void)();
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "p107-26-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const homeDir = join(root, "home");
  const projectDir = join(root, "project");
  mkdirSync(join(homeDir, ".claude"), { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  const settingsPath = join(homeDir, ".claude", "settings.json");
  const mcpPath = join(projectDir, ".mcp.json");
  return { root, homeDir, projectDir, settingsPath, mcpPath };
}

function readSettings(settingsPath: string): Record<string, any> {
  return JSON.parse(readFileSync(settingsPath, "utf8"));
}

function userHookGroups(settings: Record<string, any>, event: string): any[] {
  const groups = settings.hooks?.[event];
  return Array.isArray(groups) ? groups : [];
}

describe("p107-26 counterexample 1 — user hook containing 'cortex recall' must survive uninstall", () => {
  test("pre-existing user hook with a 'cortex recall' command survives install and uninstall untouched", () => {
    const f = fixture();
    const userCommand = "echo 'remember: cortex recall failed yesterday'";
    const userGroup = {
      matcher: "startup",
      hooks: [{ type: "command", command: userCommand, timeout: 5 }],
    };
    writeFileSync(
      f.settingsPath,
      JSON.stringify({ theme: "solarized", hooks: { SessionStart: [userGroup] } }, null, 2) + "\n",
    );

    installHarness("claude-code", { homeDir: f.homeDir, projectDir: f.projectDir });

    // Install must not classify the user's hook as Cortex-owned.
    const afterInstall = readSettings(f.settingsPath);
    const afterInstallUserGroups = userHookGroups(afterInstall, "SessionStart").filter((g) =>
      JSON.stringify(g).includes(userCommand),
    );
    expect(afterInstallUserGroups.length).toBe(1);

    uninstallHarness("claude-code", { homeDir: f.homeDir, projectDir: f.projectDir });

    // Uninstall must leave the user's hook completely untouched.
    const afterUninstall = readSettings(f.settingsPath);
    const surviving = userHookGroups(afterUninstall, "SessionStart").filter((g) =>
      JSON.stringify(g).includes(userCommand),
    );
    expect(surviving.length).toBe(1);
    expect(surviving[0]).toEqual(userGroup);
    expect(afterUninstall.theme).toBe("solarized");
  });
});

describe("p107-26 counterexample 2 — manual drift after install must be reported and preserved", () => {
  test("user-edited owned MCP entry and hook are not deleted; uninstall reports drift", () => {
    const f = fixture();
    writeFileSync(
      f.settingsPath,
      JSON.stringify({ theme: "solarized" }, null, 2) + "\n",
    );

    installHarness("claude-code", { homeDir: f.homeDir, projectDir: f.projectDir });

    // Simulate manual post-setup drift: user edits the Cortex-owned MCP URL and
    // tweaks the installed Cortex hook command.
    const mcpBefore = JSON.parse(readFileSync(f.mcpPath, "utf8"));
    const driftedUrl = "http://127.0.0.1:9999/custom-mcp";
    mcpBefore.mcpServers.cortex.url = driftedUrl;
    writeFileSync(f.mcpPath, JSON.stringify(mcpBefore, null, 2) + "\n");

    const settingsBefore = readSettings(f.settingsPath);
    const sessionStart = userHookGroups(settingsBefore, "SessionStart");
    const cortexGroup = sessionStart.find((g) =>
      Array.isArray(g.hooks) &&
      g.hooks.some((h: any) => typeof h.command === "string" && h.command.includes("cortex recall")),
    );
    expect(cortexGroup).toBeDefined();
    const originalCommand: string = cortexGroup.hooks[0].command;
    const driftedCommand = originalCommand + " # user-tuned";
    cortexGroup.hooks[0].command = driftedCommand;
    writeFileSync(f.settingsPath, JSON.stringify(settingsBefore, null, 2) + "\n");

    const report = uninstallHarness("claude-code", {
      homeDir: f.homeDir,
      projectDir: f.projectDir,
    });

    // The report must surface drift (any structured or textual drift signal).
    const reportText = JSON.stringify(report).toLowerCase();
    expect(reportText).toContain("drift");

    // Uninstall must refuse to overwrite/delete the user's modified content.
    expect(existsSync(f.mcpPath)).toBe(true);
    const mcpAfter = JSON.parse(readFileSync(f.mcpPath, "utf8"));
    expect(mcpAfter.mcpServers?.cortex?.url).toBe(driftedUrl);

    expect(existsSync(f.settingsPath)).toBe(true);
    const settingsAfter = readSettings(f.settingsPath);
    const driftedSurviving = userHookGroups(settingsAfter, "SessionStart").filter((g) =>
      JSON.stringify(g).includes(driftedCommand),
    );
    expect(driftedSurviving.length).toBe(1);
  });
});

describe("p107-26 matched recovery controls — clean paths still pass", () => {
  test("control 1a: user hook with the word 'cortex' (not an owned command) survives; owned hooks are removed", () => {
    const f = fixture();
    const userCommand = "echo 'cortex status: ready'";
    const userGroup = {
      matcher: "startup",
      hooks: [{ type: "command", command: userCommand, timeout: 5 }],
    };
    writeFileSync(
      f.settingsPath,
      JSON.stringify({ theme: "solarized", hooks: { SessionStart: [userGroup] } }, null, 2) + "\n",
    );

    installHarness("claude-code", { homeDir: f.homeDir, projectDir: f.projectDir });
    uninstallHarness("claude-code", { homeDir: f.homeDir, projectDir: f.projectDir });

    const settingsAfter = readSettings(f.settingsPath);
    const groups = userHookGroups(settingsAfter, "SessionStart");
    const userSurviving = groups.filter((g) => JSON.stringify(g).includes(userCommand));
    expect(userSurviving.length).toBe(1);
    expect(userSurviving[0]).toEqual(userGroup);
    // Cortex's own SessionStart group must be gone.
    const ownedRemaining = groups.filter((g) =>
      Array.isArray(g.hooks) &&
      g.hooks.some((h: any) => typeof h.command === "string" && h.command.includes("project standing brief")),
    );
    expect(ownedRemaining.length).toBe(0);
    expect(settingsAfter.theme).toBe("solarized");
  });

  test("control 1b: p96 applyManagedUndo preserves a user hook mentioning cortex recall", () => {
    const userHook = {
      hooks: [{ type: "command", command: "cortex recall --query 'my personal notes'", timeout: 5 }],
    };
    const current = JSON.stringify(
      {
        hooks: { SessionStart: [userHook] },
        mcpServers: { cortex: { type: "http", url: "http://127.0.0.1:8787/mcp" } },
        cortexManaged: "cortex/p96-setup@1",
      },
      null,
      2,
    ) + "\n";
    const undone = applyManagedUndo(current, ["mcpServers.cortex", "cortexManaged"]);
    const parsed = JSON.parse(undone);
    const groups = parsed.hooks?.SessionStart ?? [];
    expect(groups.some((g: any) => JSON.stringify(g).includes("cortex recall --query"))).toBe(true);
    expect(parsed.mcpServers?.cortex).toBeUndefined();
    expect(parsed.cortexManaged).toBeUndefined();
  });

  test("control 2: unmodified install uninstalls cleanly and keeps unrelated user keys", () => {
    const f = fixture();
    writeFileSync(
      f.settingsPath,
      JSON.stringify({ theme: "solarized" }, null, 2) + "\n",
    );

    installHarness("claude-code", { homeDir: f.homeDir, projectDir: f.projectDir });
    const report = uninstallHarness("claude-code", {
      homeDir: f.homeDir,
      projectDir: f.projectDir,
    });

    const settingsAfter = readSettings(f.settingsPath);
    expect(settingsAfter.theme).toBe("solarized");
    expect(settingsAfter.hooks).toBeUndefined();
    if (existsSync(f.mcpPath)) {
      const mcpAfter = JSON.parse(readFileSync(f.mcpPath, "utf8"));
      expect(mcpAfter.mcpServers?.cortex).toBeUndefined();
    }
    // Unmodified uninstall must not be blocked; report should list files it touched.
    expect(Array.isArray(report)).toBe(true);
    expect(report.length).toBe(1);
    expect(report[0]!.files.length).toBeGreaterThan(0);
  });
});
