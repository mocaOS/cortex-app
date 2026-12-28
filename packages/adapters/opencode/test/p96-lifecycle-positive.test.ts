import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildOpenCodeConfig,
  buildOpenCodeInstallCommands,
  probeOpenCodeLifecycleConfig,
} from "../src/config.ts";
import { createOpenCodeCortexPlugin } from "../src/plugin.ts";
const LIFECYCLE_PLUGIN = "@mocaos/cortex-opencode";
const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) (cleanups.pop() as () => void)();
});

describe("OpenCode lifecycle plugin opt-in", () => {
  test("default and explicit false keep tools-only installs tools-only", () => {
    for (const config of [
      buildOpenCodeConfig(),
      buildOpenCodeConfig({ enableLifecyclePlugin: false }),
    ]) {
      expect(config.plugins ?? []).not.toContain(LIFECYCLE_PLUGIN);
      expect(probeOpenCodeLifecycleConfig(config)).toEqual({
        mcpConfigured: true, pluginLoaded: false, toolsOnly: true,
      });
    }
    const base = buildOpenCodeInstallCommands();
    expect(base.commands.join("\n")).not.toContain(LIFECYCLE_PLUGIN);
  });

  test("opt-in appends the lifecycle plugin once without enabling auto-seed", () => {
    const config = buildOpenCodeConfig({
      enableLifecyclePlugin: true,
      plugins: ["existing-plugin", LIFECYCLE_PLUGIN],
    });
    expect(config.plugins?.filter((entry) => entry === LIFECYCLE_PLUGIN)).toHaveLength(1);
    expect(config.plugins).toContain("existing-plugin");
    expect(probeOpenCodeLifecycleConfig(config)).toEqual({
      mcpConfigured: true, pluginLoaded: true, toolsOnly: false,
    });
    expect(JSON.stringify(config)).not.toMatch(/"autoSeedRepo"\s*:\s*true/);
    expect(buildOpenCodeConfig({ enableLifecyclePlugin: true }).plugins).toEqual([LIFECYCLE_PLUGIN]);
  });

  test("install commands add one lifecycle command only when opted in", () => {
    const base = buildOpenCodeInstallCommands();
    const opted = buildOpenCodeInstallCommands({ enableLifecyclePlugin: true });
    expect(opted.commands.filter((command) => command.includes(LIFECYCLE_PLUGIN))).toHaveLength(1);
    expect(new Set(opted.commands).size).toBe(opted.commands.length);
    for (const command of base.commands) expect(opted.commands).toContain(command);
  });

  test("tools-only defaults never seed a repository on session start", async () => {
    const repo = mkdtempSync(join(tmpdir(), "cortex-p96-lifecycle-"));
    cleanups.push(() => rmSync(repo, { recursive: true, force: true }));
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, stdio: "ignore" });
    const config = buildOpenCodeConfig();
    expect(probeOpenCodeLifecycleConfig(config)).toMatchObject({ toolsOnly: true });
    const plugin = createOpenCodeCortexPlugin({ cwd: repo, logger: () => {} });
    expect(await plugin.sessionStart({ cwd: repo })).toEqual({ seeded: false, scheduled: false });
  });
});
