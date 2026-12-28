import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildOpenCodeConfig,
  buildOpenCodeInstallCommands,
  probeOpenCodeLifecycleConfig,
} from "../src/config.ts";

const dirs: string[] = [];
const PLUGIN = "@mocaos/cortex-opencode";

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

function tempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "cortex-lifecycle-negative-"));
  dirs.push(dir);
  writeFileSync(join(dir, "README.md"), "sentinel\n");
  return dir;
}
type LifecycleConfig = Parameters<typeof probeOpenCodeLifecycleConfig>[0];
const probe = (config: unknown) => probeOpenCodeLifecycleConfig(config as LifecycleConfig);

describe("coding host lifecycle opt-in", () => {
  test("default install stays tools-only and never loads the lifecycle plugin", () => {
    const config = buildOpenCodeConfig();
    expect(config.plugins ?? []).not.toContain(PLUGIN);
    expect(probe(config)).toEqual({ mcpConfigured: true, pluginLoaded: false, toolsOnly: true });
    expect(JSON.stringify(buildOpenCodeInstallCommands())).not.toContain(PLUGIN);
  });

  test("opt-in appends the plugin without duplicating entries or enabling autoSeedRepo", () => {
    const config = buildOpenCodeConfig({
      enableLifecyclePlugin: true,
      plugins: ["@mocaos/other", PLUGIN],
    });
    const plugins = config.plugins ?? [];
    expect(plugins).toContain("@mocaos/other");
    expect(plugins.filter((p) => p === PLUGIN)).toHaveLength(1);
    expect(config.autoSeedRepo).toBeUndefined();
    expect(probe(config)).toEqual({ mcpConfigured: true, pluginLoaded: true, toolsOnly: false });
    const install = buildOpenCodeInstallCommands({ enableLifecyclePlugin: true });
    expect(JSON.stringify(install)).toContain(PLUGIN);
  });

  test("a tools-only choice never seeds a repository on disk", () => {
    const repo = tempRepo();
    const configPath = join(repo, "opencode.json");
    writeFileSync(configPath, JSON.stringify(buildOpenCodeConfig(), null, 2));
    const stored = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    expect(probe(stored)).toEqual({ mcpConfigured: true, pluginLoaded: false, toolsOnly: true });
    expect(existsSync(join(repo, ".cortex"))).toBe(false);
    expect(existsSync(join(repo, ".git"))).toBe(false);
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("sentinel\n");
  });
});
