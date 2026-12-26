/**
 * Wave 30 Slice D — `cortex install` / `cortex uninstall`.
 *
 * Every assertion runs in temp home/project directories, so the real machine
 * config is never read or written. The four properties from the brief are
 * pinned per harness: backup before mutation, non-clobbering deep merge,
 * byte-identical second run (idempotency), and a clean uninstall that leaves
 * user settings intact.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  SUPPORTED_HARNESSES,
  detectHarness,
  installHarness,
  smokeCheckHermesPlugin,
  uninstallHarness,
  type HarnessInstallReport,
} from "../src/installer.ts";
import { runCli } from "../src/index.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) (cleanups.pop() as () => void)();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

function single(reports: HarnessInstallReport[], harness: string): HarnessInstallReport {
  const report = reports.find((entry) => entry.harness === harness);
  if (!report) throw new Error(`no report for ${harness}`);
  return report;
}

function actions(report: HarnessInstallReport): string[] {
  return report.files.map((file) => file.action);
}

const HERMES_PROVIDER_FILES = [
  "__init__.py",
  "client.py",
  "p58_continuity.py",
  "p75_proof.py",
  "config_schema.py",
  "cli.py",
  "plugin.yaml",
  "README.md",
  "plugin-catalog-entry.yaml",
];
const HERMES_CREATED_ACTIONS: Array<"create" | "update" | "unchanged" | "remove"> = [
  "create",
  "create",
  ...HERMES_PROVIDER_FILES.map(() => "create" as const),
];
const HERMES_UNCHANGED_ACTIONS: Array<"create" | "update" | "unchanged" | "remove"> = [
  "unchanged",
  "unchanged",
  ...HERMES_PROVIDER_FILES.map(() => "unchanged" as const),
];
function hermesProviderPaths(profileHome: string): string[] {
  return HERMES_PROVIDER_FILES.map((file) =>
    join(profileHome, "plugins", "cortex", file),
  );
}

// ---------------------------------------------------------------------------
// claude-code
// ---------------------------------------------------------------------------

describe("install claude-code", () => {
  function fixture() {
    const home = tempDir("cortex-install-home-");
    const project = tempDir("cortex-install-project-");
    const settingsPath = join(home, ".claude", "settings.json");
    const mcpPath = join(project, ".mcp.json");
    const userSettings = {
      theme: "dark",
      permissions: { allow: ["Bash(git status)"] },
      hooks: {
        SessionStart: [
          { hooks: [{ type: "command", command: "echo user-session", timeout: 5 }] },
        ],
        Stop: [{ hooks: [{ type: "command", command: "echo user-stop", timeout: 5 }] }],
      },
    };
    const userMcp = {
      mcpServers: { github: { type: "stdio", command: "github-mcp" } },
      customTopLevel: true,
    };
    writeJson(settingsPath, userSettings);
    writeJson(mcpPath, userMcp);
    return { home, project, settingsPath, mcpPath, userSettings, userMcp };
  }

  test("backs up, deep-merges beside user hooks/servers, and is idempotent", () => {
    const { home, project, settingsPath, mcpPath } = fixture();
    const originalSettings = readFileSync(settingsPath, "utf8");
    const originalMcp = readFileSync(mcpPath, "utf8");

    const [report] = installHarness("claude-code", { homeDir: home, projectDir: project });
    expect(report?.detected).toBe(true);
    expect(actions(report as HarnessInstallReport)).toEqual(["update", "update"]);
    expect((report as HarnessInstallReport).files.every((file) => file.backupPath)).toBe(true);
    expect(readFileSync(`${settingsPath}.cortex.bak`, "utf8")).toBe(originalSettings);
    expect(readFileSync(`${mcpPath}.cortex.bak`, "utf8")).toBe(originalMcp);

    const settings = readJson(settingsPath);
    expect(settings.theme).toBe("dark");
    expect(settings.permissions).toEqual({ allow: ["Bash(git status)"] });
    const hooks = settings.hooks as Record<string, unknown[]>;
    expect(hooks.SessionStart).toHaveLength(2);
    expect(JSON.stringify(hooks.SessionStart?.[0])).toContain("echo user-session");
    expect(JSON.stringify(hooks.SessionStart?.[1])).toContain("cortex recall");
    expect(JSON.stringify(hooks.UserPromptSubmit?.[0])).toContain("cortex recall");
    expect(JSON.stringify(hooks.PreCompact?.[0])).toContain("cortex record");
    expect(JSON.stringify(hooks.Stop?.[0])).toContain("echo user-stop");
    // Stop is explicit opt-in: the default install leaves the user Stop hook alone.
    expect(hooks.Stop).toHaveLength(1);
    const generatedHooks = JSON.stringify([
      hooks.SessionStart?.[1],
      hooks.UserPromptSubmit?.[0],
      hooks.PreCompact?.[0],
    ]);
    expect(generatedHooks).toContain("node");
    expect(generatedHooks).toContain("bun");
    expect(generatedHooks).not.toContain("jq");
    expect(generatedHooks).not.toContain("sha256sum");

    const mcp = readJson(mcpPath);
    expect(mcp.customTopLevel).toBe(true);
    const servers = mcp.mcpServers as Record<string, Record<string, unknown>>;
    expect(servers.github).toEqual({ type: "stdio", command: "github-mcp" });
    expect(servers.cortex?.type).toBe("http");
    expect(servers.cortex?.url).toBe("http://127.0.0.1:8787/mcp");
    expect(servers["cortex-local"]?.command).toBe("npx");

    const firstSettings = readFileSync(settingsPath, "utf8");
    const firstMcp = readFileSync(mcpPath, "utf8");
    const [again] = installHarness("claude-code", { homeDir: home, projectDir: project });
    expect(actions(again as HarnessInstallReport)).toEqual(["unchanged", "unchanged"]);
    expect(readFileSync(settingsPath, "utf8")).toBe(firstSettings);
    expect(readFileSync(mcpPath, "utf8")).toBe(firstMcp);
    expect((again as HarnessInstallReport).files.every((file) => file.backupPath === undefined)).toBe(
      true,
    );
  });

  test("uninstall removes only Cortex-owned entries", () => {
    const { home, project, settingsPath, mcpPath } = fixture();
    installHarness("claude-code", { homeDir: home, projectDir: project });
    const report = single(
      uninstallHarness("claude-code", { homeDir: home, projectDir: project }),
      "claude-code",
    );
    expect(report.installed).toBe(true);

    const settings = readJson(settingsPath);
    expect(settings.theme).toBe("dark");
    expect(settings.permissions).toEqual({ allow: ["Bash(git status)"] });
    const hooks = settings.hooks as Record<string, unknown[]>;
    expect(hooks.SessionStart).toHaveLength(1);
    expect(JSON.stringify(hooks.SessionStart?.[0])).toContain("echo user-session");
    expect(hooks.UserPromptSubmit).toBeUndefined();
    expect(hooks.PreCompact).toBeUndefined();
    expect(JSON.stringify(hooks.Stop?.[0])).toContain("echo user-stop");

    const mcp = readJson(mcpPath);
    expect(mcp.customTopLevel).toBe(true);
    expect(mcp.mcpServers).toEqual({ github: { type: "stdio", command: "github-mcp" } });
  });

  test("--stop-checkpoint opts in to the bounded refs-only Stop hook beside user hooks", () => {
    const { home, project, settingsPath } = fixture();
    installHarness("claude-code", {
      homeDir: home,
      projectDir: project,
      scopeId: "team:pricing",
      stopCheckpoint: true,
    });
    const settings = readJson(settingsPath);
    const hooks = settings.hooks as Record<string, Array<Record<string, unknown>>>;
    expect(hooks.Stop).toHaveLength(2);
    expect(JSON.stringify(hooks.Stop?.[0])).toContain("echo user-stop");
    const stop = hooks.Stop?.[1] as { hooks: Array<{ command: string; timeout: number }> };
    expect(stop.hooks[0]?.timeout).toBe(30);
    expect(stop.hooks[0]?.command).toContain("cortex record");
    expect(stop.hooks[0]?.command).toContain("claude_code_session_checkpoint");
    expect(stop.hooks[0]?.command).toContain("claude-code-stop:");
    expect(stop.hooks[0]?.command).toContain("transcript_sha256");
    expect(stop.hooks[0]?.command).toContain('"--scope","team:pricing"');
    expect(stop.hooks[0]?.command).toContain("refsOnly");
    expect(stop.hooks[0]?.command).not.toContain("jq");
    expect(stop.hooks[0]?.command).not.toContain("sha256sum");
    const syntax = Bun.spawnSync(["sh", "-n", "-c", stop.hooks[0]?.command ?? ""]);
    expect(syntax.exitCode).toBe(0);

    const [again] = installHarness("claude-code", {
      homeDir: home,
      projectDir: project,
      scopeId: "team:pricing",
      stopCheckpoint: true,
    });
    expect(actions(again as HarnessInstallReport)).toEqual(["unchanged", "unchanged"]);

    uninstallHarness("claude-code", { homeDir: home, projectDir: project });
    const after = readJson(settingsPath);
    const afterHooks = after.hooks as Record<string, unknown[]>;
    expect(afterHooks.Stop).toHaveLength(1);
    expect(JSON.stringify(afterHooks.Stop?.[0])).toContain("echo user-stop");
  });

  test("--dry-run reports the plan and writes nothing", () => {
    const home = tempDir("cortex-install-dry-home-");
    const project = tempDir("cortex-install-dry-project-");
    const [report] = installHarness("claude-code", {
      homeDir: home,
      projectDir: project,
      dryRun: true,
    });
    expect(actions(report as HarnessInstallReport)).toEqual(["create", "create"]);
    expect((report as HarnessInstallReport).files[0]?.diff).toContain("+ mcpServers");
    expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);
    expect(existsSync(join(project, ".mcp.json"))).toBe(false);
    expect(existsSync(join(project, ".mcp.json.cortex.bak"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// opencode
// ---------------------------------------------------------------------------

describe("install opencode", () => {
  test("preserves providers/agents, unions plugins, and is idempotent", () => {
    const home = tempDir("cortex-install-oc-home-");
    const project = tempDir("cortex-install-oc-project-");
    const path = join(project, "opencode.json");
    writeJson(path, {
      $schema: "https://example.com/custom.json",
      model: "anthropic/claude-sonnet-4",
      provider: { anthropic: { options: { apiKey: "{env:ANTHROPIC_API_KEY}" } } },
      mcp: {
        servers: {
          github: { type: "remote", url: "https://example.com/github/mcp" },
        },
      },
      plugin: ["@other/existing-plugin"],
      skills: [".opencode/skills", "./team-skills"],
      permissions: [{ action: "tool", resource: "github_*", effect: "allow" }],
    });
    const original = readFileSync(path, "utf8");

    const [first] = installHarness("opencode", { homeDir: home, projectDir: project });
    expect(actions(first as HarnessInstallReport)).toEqual(["update"]);
    expect(readFileSync(`${path}.cortex.bak`, "utf8")).toBe(original);

    const merged = readJson(path);
    expect(merged.$schema).toBe("https://example.com/custom.json");
    expect(merged.provider).toEqual({ anthropic: { options: { apiKey: "{env:ANTHROPIC_API_KEY}" } } });
    expect(merged.plugins).toEqual(["@other/existing-plugin", "@mocaos/cortex-opencode"]);
    expect(merged.plugin).toBeUndefined();
    expect(merged.skills).toEqual([".opencode/skills", "./team-skills"]);
    const servers = (merged.mcp as Record<string, Record<string, unknown>>).servers as Record<
      string,
      Record<string, unknown>
    >;
    expect(servers.github).toEqual({ type: "remote", url: "https://example.com/github/mcp" });
    expect(servers.cortex?.headers).toEqual({ "X-API-Key": "{env:CORTEX_API_KEY}" });
    expect(servers["cortex-local"]?.command).toEqual([
      "npx",
      "-y",
      "@mocaos/cortex-mcp",
      "--db",
      join(home, ".cortex", "cortex.db"),
      "--scope",
      "scope:private",
    ]);
    const localEnv = servers["cortex-local"]?.environment as Record<string, string>;
    expect(localEnv.CORTEX_DB).toBe(join(home, ".cortex", "cortex.db"));
    expect(localEnv.CORTEX_SCOPE).toBe("scope:private");
    expect("CORTEX_URL" in localEnv).toBe(false);

    const text = readFileSync(path, "utf8");
    const [second] = installHarness("opencode", { homeDir: home, projectDir: project });
    expect(actions(second as HarnessInstallReport)).toEqual(["unchanged"]);
    expect(readFileSync(path, "utf8")).toBe(text);

    uninstallHarness("opencode", { homeDir: home, projectDir: project });
    const removed = readJson(path);
    expect(removed.provider).toBeDefined();
    // `$schema` and skills are user config: uninstall must never remove them.
    expect(removed.$schema).toBe("https://example.com/custom.json");
    expect(removed.plugins).toEqual(["@other/existing-plugin"]);
    expect(removed.plugin).toBeUndefined();
    expect(removed.skills).toEqual([".opencode/skills", "./team-skills"]);
    const remaining = (removed.mcp as Record<string, Record<string, unknown>>).servers as Record<
      string,
      unknown
    >;
    expect(remaining.github).toBeDefined();
    expect(remaining.cortex).toBeUndefined();
    expect(remaining["cortex-local"]).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// openclaw
// ---------------------------------------------------------------------------

describe("install openclaw", () => {
  test("merges MCP + skill env beside agents and channels", () => {
    const home = tempDir("cortex-install-claw-home-");
    const project = tempDir("cortex-install-claw-project-");
    const path = join(home, ".openclaw", "openclaw.json");
    writeJson(path, {
      agents: { builder: { model: "anthropic/claude-sonnet-4" } },
      channels: { slack: { enabled: true } },
      mcp: { servers: { other: { command: "other-mcp" } } },
      skills: { entries: { other: { enabled: true, env: { OTHER: "1" } } } },
    });
    const original = readFileSync(path, "utf8");

    const [first] = installHarness("openclaw", { homeDir: home, projectDir: project });
    expect(actions(first as HarnessInstallReport)).toEqual(["update"]);
    expect(readFileSync(`${path}.cortex.bak`, "utf8")).toBe(original);

    const merged = readJson(path);
    expect(merged.agents).toEqual({ builder: { model: "anthropic/claude-sonnet-4" } });
    expect(merged.channels).toEqual({ slack: { enabled: true } });
    const servers = (merged.mcp as Record<string, Record<string, unknown>>).servers as Record<
      string,
      Record<string, unknown>
    >;
    expect(servers.other).toEqual({ command: "other-mcp" });
    expect(servers.cortex?.transport).toBe("streamable-http");
    expect(servers["cortex-local"]?.command).toBe("npx");
    const entries = (merged.skills as Record<string, Record<string, unknown>>).entries as Record<
      string,
      Record<string, unknown>
    >;
    expect(entries.other).toEqual({ enabled: true, env: { OTHER: "1" } });
    expect((entries.cortex?.env as Record<string, string>).CORTEX_SCOPE).toBe("private");

    const text = readFileSync(path, "utf8");
    const [second] = installHarness("openclaw", { homeDir: home, projectDir: project });
    expect(actions(second as HarnessInstallReport)).toEqual(["unchanged"]);
    expect(readFileSync(path, "utf8")).toBe(text);

    uninstallHarness("openclaw", { homeDir: home, projectDir: project });
    const removed = readJson(path);
    expect(removed.agents).toEqual({ builder: { model: "anthropic/claude-sonnet-4" } });
    const remaining = (removed.mcp as Record<string, Record<string, unknown>>).servers as Record<
      string,
      unknown
    >;
    expect(remaining.other).toBeDefined();
    expect(remaining.cortex).toBeUndefined();
    const remainingEntries = (removed.skills as Record<string, Record<string, unknown>>)
      .entries as Record<string, unknown>;
    expect(remainingEntries.other).toBeDefined();
    expect(remainingEntries.cortex).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// pi
// ---------------------------------------------------------------------------

describe("install pi", () => {
  test("extends .pi/settings.json and .pi/mcp.json without clobbering", () => {
    const home = tempDir("cortex-install-pi-home-");
    const project = tempDir("cortex-install-pi-project-");
    mkdirSync(join(project, ".pi"), { recursive: true });
    const settingsPath = join(project, ".pi", "settings.json");
    const mcpPath = join(project, ".pi", "mcp.json");
    writeJson(settingsPath, { extensions: ["@other/extension"], theme: "light" });
    writeJson(mcpPath, { mcpServers: { other: { command: "other-mcp" } } });

    const [first] = installHarness("pi", { homeDir: home, projectDir: project });
    expect(actions(first as HarnessInstallReport)).toEqual(["update", "update"]);
    expect(readFileSync(`${settingsPath}.cortex.bak`, "utf8")).toContain("@other/extension");

    const settings = readJson(settingsPath);
    expect(settings.theme).toBe("light");
    expect(settings.extensions).toEqual(["@other/extension", "@mocaos/cortex-pi"]);
    const mcp = readJson(mcpPath);
    const servers = mcp.mcpServers as Record<string, Record<string, unknown>>;
    expect(servers.other).toEqual({ command: "other-mcp" });
    expect(servers.cortex?.exposure).toBe("direct");
    expect(servers["cortex-local"]?.exposure).toBe("direct");

    const text = readFileSync(mcpPath, "utf8");
    const [second] = installHarness("pi", { homeDir: home, projectDir: project });
    expect(actions(second as HarnessInstallReport)).toEqual(["unchanged", "unchanged"]);
    expect(readFileSync(mcpPath, "utf8")).toBe(text);

    uninstallHarness("pi", { homeDir: home, projectDir: project });
    const after = readJson(settingsPath);
    expect(after.theme).toBe("light");
    expect(after.extensions).toEqual(["@other/extension"]);
    const afterMcp = readJson(mcpPath);
    expect(Object.keys(afterMcp.mcpServers as Record<string, unknown>)).toEqual(["other"]);
  });

  test("honours an explicit URL, scope and literal API key", () => {
    const home = tempDir("cortex-install-pi2-home-");
    const project = tempDir("cortex-install-pi2-project-");
    installHarness("pi", {
      homeDir: home,
      projectDir: project,
      cortexUrl: "https://cortex.example.com/",
      scopeId: "scope:team_platform",
      apiKey: "cortex_rw_literal",
      continuity: true,
    });
    const mcp = readJson(join(project, ".pi", "mcp.json"));
    const servers = mcp.mcpServers as Record<string, Record<string, unknown>>;
    expect(servers.cortex?.url).toBe("https://cortex.example.com/mcp");
    expect(servers.cortex?.headers).toEqual({ "X-API-Key": "cortex_rw_literal" });
    expect((servers["cortex-local"]?.env as Record<string, string>).CORTEX_SCOPE).toBe(
      "scope:team_platform",
    );
    const sidecar = readJson(join(home, ".cortex", "pi-continuity.json"));
    expect(sidecar).toMatchObject({
      enabled: true,
      daemonUrl: "https://cortex.example.com",
      apiKey: "cortex_rw_literal",
      scopedKey: "cortex_rw_literal",
      scopeId: "scope:team_platform",
    });
  });

  test("writes the continuity sidecar only when --continuity is passed", () => {
    const home = tempDir("cortex-install-pi3-home-");
    const project = tempDir("cortex-install-pi3-project-");
    const sidecar = join(home, ".cortex", "pi-continuity.json");

    installHarness("pi", { homeDir: home, projectDir: project });
    expect(existsSync(sidecar)).toBe(false);

    const [report] = installHarness("pi", {
      homeDir: home,
      projectDir: project,
      continuity: true,
    });
    expect(report?.installed).toBe(true);
    expect(readJson(sidecar)).toMatchObject({
      enabled: true,
      daemonUrl: "http://127.0.0.1:8787",
      scopeId: "scope:private",
    });
    expect(readJson(sidecar)).not.toHaveProperty("apiKey");
    expect(statSync(sidecar).mode & 0o777).toBe(0o600);

    const [again] = installHarness("pi", {
      homeDir: home,
      projectDir: project,
      continuity: true,
    });
    expect(actions(again as HarnessInstallReport)).toEqual([
      "unchanged",
      "unchanged",
      "unchanged",
    ]);

    uninstallHarness("pi", { homeDir: home, projectDir: project });
    expect(existsSync(sidecar)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// hermes and `all`
// ---------------------------------------------------------------------------

describe("install hermes", () => {
  test("writes the sidecar and status marker, then removes them cleanly", () => {
    const home = tempDir("cortex-install-hermes-home-");
    const project = tempDir("cortex-install-hermes-project-");
    mkdirSync(join(home, ".hermes", "plugins", "cortex"), { recursive: true });
    const sidecar = join(home, ".hermes", "cortex.json");
    writeJson(sidecar, { cli: "/usr/local/bin/cortex", timeout_s: 5 });

    installHarness("hermes", { homeDir: home, projectDir: project });
    const config = readJson(sidecar);
    expect(config.cli).toBe("/usr/local/bin/cortex");
    expect(config.url).toBe("http://127.0.0.1:8787");
    // No --scope: Hermes must stay unpinned so reads default to all authorized
    // scopes (OB-17). Any `scope` key in cortex.json pins recall.
    expect("scope" in config).toBe(false);
    expect(config.scope).toBeUndefined();
    const status = readJson(join(home, ".hermes", "plugins", "cortex", "status.json"));
    expect(status.provider).toBe("cortex");
    expect("scope" in status).toBe(false);

    const firstSidecar = readFileSync(sidecar, "utf8");
    const firstStatus = readFileSync(join(home, ".hermes", "plugins", "cortex", "status.json"), "utf8");
    installHarness("hermes", { homeDir: home, projectDir: project });
    expect(readFileSync(sidecar, "utf8")).toBe(firstSidecar);
    expect(readFileSync(join(home, ".hermes", "plugins", "cortex", "status.json"), "utf8")).toBe(
      firstStatus,
    );

    uninstallHarness("hermes", { homeDir: home, projectDir: project });
    const after = readJson(sidecar);
    expect(after.url).toBeUndefined();
    expect(after.scope).toBeUndefined();
    expect(after.cli).toBe("/usr/local/bin/cortex");
    expect(existsSync(join(home, ".hermes", "plugins", "cortex", "status.json"))).toBe(false);
  });

  test("preserves an existing custom scope and user keys when --scope is omitted", () => {
    const home = tempDir("cortex-install-hermes-keep-home-");
    const project = tempDir("cortex-install-hermes-keep-project-");
    mkdirSync(join(home, ".hermes", "plugins", "cortex"), { recursive: true });
    const sidecar = join(home, ".hermes", "cortex.json");
    writeJson(sidecar, { scope: "scope:team:existing", timeout_s: 12 });

    installHarness("hermes", { homeDir: home, projectDir: project });
    const config = readJson(sidecar);
    expect(config.scope).toBe("scope:team:existing");
    expect(config.timeout_s).toBe(12);
    expect(config.url).toBe("http://127.0.0.1:8787");
  });

  test("writes cortex.json and status.json with 0600 permissions, tightening pre-existing 0644 files", () => {
    // Fresh install: both files must be created 0600.
    const freshHome = tempDir("cortex-install-hermes-mode-fresh-");
    const freshProject = tempDir("cortex-install-hermes-mode-fresh-project-");
    installHarness("hermes", { homeDir: freshHome, projectDir: freshProject });
    const freshSidecar = join(freshHome, ".hermes", "cortex.json");
    const freshStatus = join(freshHome, ".hermes", "plugins", "cortex", "status.json");
    expect(statSync(freshSidecar).mode & 0o777).toBe(0o600);
    expect(statSync(freshStatus).mode & 0o777).toBe(0o600);

    // Pre-existing 0644 files rewritten by install: must be tightened to 0600.
    const home = tempDir("cortex-install-hermes-mode-home-");
    const project = tempDir("cortex-install-hermes-mode-project-");
    const sidecar = join(home, ".hermes", "cortex.json");
    const statusPath = join(home, ".hermes", "plugins", "cortex", "status.json");
    writeJson(sidecar, { cli: "/usr/local/bin/cortex", timeout_s: 5 });
    writeJson(statusPath, { provider: "cortex", entry: "__init__.py" });
    chmodSync(sidecar, 0o644);
    chmodSync(statusPath, 0o644);
    installHarness("hermes", { homeDir: home, projectDir: project });
    expect(statSync(sidecar).mode & 0o777).toBe(0o600);
    expect(statSync(statusPath).mode & 0o777).toBe(0o600);

    // Unchanged content with loose 0644 permissions must ALSO be tightened to 0600.
    chmodSync(sidecar, 0o644);
    chmodSync(statusPath, 0o644);
    const unchanged = installHarness("hermes", { homeDir: home, projectDir: project });
    expect(unchanged[0]?.files.map((f) => f.action)).toEqual(HERMES_UNCHANGED_ACTIONS);
    expect(statSync(sidecar).mode & 0o777).toBe(0o600);
    expect(statSync(statusPath).mode & 0o777).toBe(0o600);
  });

  test("writes an explicit --scope to cortex.json and status.json, and uninstall cleans up", () => {
    const home = tempDir("cortex-install-hermes-pin-home-");
    const project = tempDir("cortex-install-hermes-pin-project-");
    mkdirSync(join(home, ".hermes", "plugins", "cortex"), { recursive: true });
    const sidecar = join(home, ".hermes", "cortex.json");
    const statusPath = join(home, ".hermes", "plugins", "cortex", "status.json");
    writeJson(sidecar, { cli: "/usr/local/bin/cortex", timeout_s: 12 });

    installHarness("hermes", {
      homeDir: home,
      projectDir: project,
      scopeId: "scope:team:platform",
    });
    const config = readJson(sidecar);
    expect(config.url).toBe("http://127.0.0.1:8787");
    expect(config.scope).toBe("scope:team:platform");
    expect(config.cli).toBe("/usr/local/bin/cortex");
    expect(config.timeout_s).toBe(12);
    const status = readJson(statusPath);
    expect(status.provider).toBe("cortex");
    expect(status.scope).toBe("scope:team:platform");

    const firstSidecar = readFileSync(sidecar, "utf8");
    installHarness("hermes", {
      homeDir: home,
      projectDir: project,
      scopeId: "scope:team:platform",
    });
    expect(readFileSync(sidecar, "utf8")).toBe(firstSidecar);

    uninstallHarness("hermes", { homeDir: home, projectDir: project });
    const after = readJson(sidecar);
    expect(after.url).toBeUndefined();
    expect(after.scope).toBeUndefined();
    expect(after.cli).toBe("/usr/local/bin/cortex");
    expect(after.timeout_s).toBe(12);
    expect(existsSync(statusPath)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// hermes HERMES_HOME (isolated / multi-profile installs)
// ---------------------------------------------------------------------------

describe("install hermes HERMES_HOME", () => {
  /** Run with a temporary ambient `HERMES_HOME`, restoring it in `finally`. */
  function withHermesHome<T>(value: string | undefined, run: () => T): T {
    const previous = process.env.HERMES_HOME;
    if (value === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = value;
    try {
      return run();
    } finally {
      if (previous === undefined) delete process.env.HERMES_HOME;
      else process.env.HERMES_HOME = previous;
    }
  }

  function hermesFiles(home: string): { sidecar: string; status: string } {
    return {
      sidecar: join(home, "cortex.json"),
      status: join(home, "plugins", "cortex", "status.json"),
    };
  }

  test("uses $HERMES_HOME for detect, dry-run, install and uninstall without homeDir", () => {
    const profile = tempDir("cortex-hermes-env-profile-");
    const project = tempDir("cortex-hermes-env-project-");
    const { sidecar, status } = hermesFiles(profile);

    withHermesHome(profile, () => {
      expect(detectHarness("hermes", { projectDir: project })).toBe(true);

      const dry = single(
        installHarness("hermes", { projectDir: project, dryRun: true }),
        "hermes",
      );
      expect(actions(dry)).toEqual(HERMES_CREATED_ACTIONS);
      expect(dry.files.map((file) => file.path)).toEqual([
        sidecar,
        status,
        ...hermesProviderPaths(profile),
      ]);
      expect(existsSync(sidecar)).toBe(false);
      expect(existsSync(status)).toBe(false);
    });

    withHermesHome(profile, () => {
      const [report] = installHarness("hermes", { projectDir: project });
      expect(report?.detected).toBe(true);
      expect(actions(report as HarnessInstallReport)).toEqual(HERMES_CREATED_ACTIONS);
      expect(readJson(sidecar).url).toBe("http://127.0.0.1:8787");
      expect(readJson(status).provider).toBe("cortex");

      const [again] = installHarness("hermes", { projectDir: project });
      expect(actions(again as HarnessInstallReport)).toEqual(HERMES_UNCHANGED_ACTIONS);

      uninstallHarness("hermes", { projectDir: project });
      // Cortex-owned keys were the only content, so the files are removed.
      expect(existsSync(sidecar)).toBe(false);
      expect(existsSync(status)).toBe(false);
    });

    // A non-existent ambient profile is reported as "not detected", never written.
    const absent = join(tempDir("cortex-hermes-env-absent-"), "profile");
    withHermesHome(absent, () => {
      expect(detectHarness("hermes", { projectDir: project })).toBe(false);
    });
  });

  test("explicit hermesHome overrides both homeDir and $HERMES_HOME", () => {
    const home = tempDir("cortex-hermes-opt-home-");
    const ambient = tempDir("cortex-hermes-opt-ambient-");
    const explicit = tempDir("cortex-hermes-opt-explicit-");
    const project = tempDir("cortex-hermes-opt-project-");
    const { sidecar, status } = hermesFiles(explicit);
    writeJson(sidecar, { cli: "/usr/local/bin/cortex", timeout_s: 5 });

    withHermesHome(ambient, () => {
      const [report] = installHarness("hermes", {
        homeDir: home,
        projectDir: project,
        // Surrounding whitespace must be trimmed, not written as a path.
        hermesHome: `  ${explicit}  `,
      });
      expect(report?.detected).toBe(true);
      expect(report?.files.map((file) => file.path)).toEqual([
        sidecar,
        status,
        ...hermesProviderPaths(explicit),
      ]);
      expect(readJson(sidecar).url).toBe("http://127.0.0.1:8787");

      expect(existsSync(hermesFiles(ambient).sidecar)).toBe(false);
      expect(existsSync(join(home, ".hermes", "cortex.json"))).toBe(false);

      uninstallHarness("hermes", { homeDir: home, projectDir: project, hermesHome: explicit });
      const after = readJson(sidecar);
      expect(after.url).toBeUndefined();
      expect(after.scope).toBeUndefined();
      expect(after.cli).toBe("/usr/local/bin/cortex");
      expect(existsSync(status)).toBe(false);
    });
  });

  test("an explicit homeDir stays isolated from an ambient $HERMES_HOME", () => {
    const home = tempDir("cortex-hermes-iso-home-");
    const ambient = tempDir("cortex-hermes-iso-ambient-");
    const project = tempDir("cortex-hermes-iso-project-");

    mkdirSync(join(home, ".hermes"), { recursive: true });
    withHermesHome(ambient, () => {
      const [report] = installHarness("hermes", { homeDir: home, projectDir: project });
      expect(report?.detected).toBe(true);
      expect(readJson(join(home, ".hermes", "cortex.json")).url).toBe("http://127.0.0.1:8787");
      expect(existsSync(join(home, ".hermes", "plugins", "cortex", "status.json"))).toBe(true);

      expect(existsSync(hermesFiles(ambient).sidecar)).toBe(false);
      expect(existsSync(hermesFiles(ambient).status)).toBe(false);
    });
  });

  test("a whitespace-only hermesHome falls back to $HERMES_HOME", () => {
    const profile = tempDir("cortex-hermes-blank-profile-");
    const project = tempDir("cortex-hermes-blank-project-");

    withHermesHome(profile, () => {
      const [report] = installHarness("hermes", { projectDir: project, hermesHome: "   " });
      expect(report?.files.map((file) => file.path)).toEqual([
        hermesFiles(profile).sidecar,
        hermesFiles(profile).status,
        ...hermesProviderPaths(profile),
      ]);
    });
  });

  test("expands a leading ~ in hermesHome and in $HERMES_HOME", () => {
    const home = tempDir("cortex-hermes-tilde-home-");
    const project = tempDir("cortex-hermes-tilde-project-");
    // What a literal `~/...` path would resolve to: a `~` directory under cwd.
    const literalTilde = join(resolve(process.cwd()), "~");

    // Explicit option: `~` expands against the caller's home, not the cwd.
    withHermesHome(undefined, () => {
      installHarness("hermes", {
        homeDir: home,
        projectDir: project,
        hermesHome: "~/profiles/work",
      });
      const expected = hermesFiles(join(home, "profiles", "work"));
      expect(readJson(expected.sidecar).url).toBe("http://127.0.0.1:8787");
      expect(existsSync(expected.status)).toBe(true);
      expect(existsSync(join(literalTilde, "profiles", "work", "cortex.json"))).toBe(false);
    });

    // Ambient env without homeDir expands against `os.homedir()`; `--dry-run`
    // keeps the assertion from writing into the real home directory.
    withHermesHome("~/.hermes-slice-a2", () => {
      const dry = single(
        installHarness("hermes", { projectDir: project, dryRun: true }),
        "hermes",
      );
      const expected = hermesFiles(join(resolve(homedir()), ".hermes-slice-a2"));
      expect(dry.files.map((file) => file.path)).toEqual([
        expected.sidecar,
        expected.status,
        ...hermesProviderPaths(join(resolve(homedir()), ".hermes-slice-a2")),
      ]);
      expect(actions(dry)).toEqual(HERMES_CREATED_ACTIONS);
      expect(existsSync(expected.sidecar)).toBe(false);
      expect(existsSync(join(literalTilde, ".hermes-slice-a2", "cortex.json"))).toBe(false);
    });
  });
});

describe("install all", () => {
  test("detects only what exists on the machine", () => {
    const home = tempDir("cortex-install-all-home-");
    const project = tempDir("cortex-install-all-project-");
    mkdirSync(join(home, ".openclaw"), { recursive: true });

    const reports = installHarness("all", { homeDir: home, projectDir: project });
    expect(reports.map((report) => report.harness)).toEqual([...SUPPORTED_HARNESSES]);
    const installed = reports.filter((report) => report.installed);
    expect(installed.map((report) => report.harness)).toEqual(["openclaw"]);
    for (const report of reports.filter((entry) => !entry.installed)) {
      expect(report.skippedReason).toContain("not detected");
    }
    expect(existsSync(join(home, ".openclaw", "openclaw.json"))).toBe(true);
    expect(existsSync(join(project, ".mcp.json"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// installer hygiene
// ---------------------------------------------------------------------------

describe("installer hygiene", () => {
  test("invalid JSON aborts loudly, leaves the file intact and writes no backup", () => {
    const home = tempDir("cortex-install-badjson-home-");
    const project = tempDir("cortex-install-badjson-project-");
    const mcpPath = join(project, ".mcp.json");
    const original = "{ this is not valid json\n";
    writeFileSync(mcpPath, original);

    expect(() =>
      installHarness("claude-code", { homeDir: home, projectDir: project }),
    ).toThrow(/not valid JSON/);
    expect(readFileSync(mcpPath, "utf8")).toBe(original);
    expect(existsSync(`${mcpPath}.cortex.bak`)).toBe(false);
    expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);
  });

  test("the first .cortex.bak is preserved across later runs and written 0600", () => {
    const home = tempDir("cortex-install-backup-home-");
    const project = tempDir("cortex-install-backup-project-");
    const settingsPath = join(home, ".claude", "settings.json");
    writeJson(settingsPath, { theme: "dark" });

    installHarness("claude-code", { homeDir: home, projectDir: project });
    const backupPath = `${settingsPath}.cortex.bak`;
    const firstBackup = readFileSync(backupPath, "utf8");
    expect(firstBackup).toContain('"theme": "dark"');
    expect(statSync(backupPath).mode & 0o777).toBe(0o600);

    // A later user edit must not replace the original backup.
    writeJson(settingsPath, { theme: "dark", userAddedAfterInstall: true });
    const [second] = installHarness("claude-code", { homeDir: home, projectDir: project });
    expect(second?.files.some((file) => file.action === "update")).toBe(true);
    expect(readFileSync(backupPath, "utf8")).toBe(firstBackup);
    expect(readFileSync(backupPath, "utf8")).not.toContain("userAddedAfterInstall");
    expect(readFileSync(settingsPath, "utf8")).toContain("userAddedAfterInstall");
  });

  test("a literal --api-key warns about committed project config", async () => {
    const home = tempDir("cortex-install-key-home-");
    const project = tempDir("cortex-install-key-project-");
    const [report] = installHarness("opencode", {
      homeDir: home,
      projectDir: project,
      apiKey: "cortex_rw_literal",
    });
    expect(report?.warnings).toHaveLength(1);
    expect(report?.warnings[0]).toContain("literal --api-key");
    expect(report?.warnings[0]).toContain("opencode.json");
    expect(report?.warnings[0]).toContain("{env:CORTEX_API_KEY}");
    const servers = (readJson(join(project, "opencode.json")).mcp as Record<
      string,
      Record<string, unknown>
    >).servers as Record<string, Record<string, unknown>>;
    expect(servers.cortex?.headers).toEqual({ "X-API-Key": "cortex_rw_literal" });

    const cli = await runCli(
      [
        "install",
        "claude-code",
        "--home",
        home,
        "--project",
        project,
        "--api-key",
        "cortex_rw_literal",
      ],
      { env: {} },
    );
    expect(cli.exitCode).toBe(0);
    expect(cli.stderr).toContain("cortex: warning (claude-code)");
    expect(cli.stderr).toContain("literal --api-key");
    expect(cli.stderr).toContain(".mcp.json");
  });
});

// ---------------------------------------------------------------------------
// CLI wiring
// ---------------------------------------------------------------------------

describe("cortex install CLI", () => {
  test("installs via flags and prints a plan with --dry-run", async () => {
    const home = tempDir("cortex-install-cli-home-");
    const project = tempDir("cortex-install-cli-project-");
    const result = await runCli(
      ["install", "opencode", "--home", home, "--project", project, "--dry-run", "--json"],
      { env: {} },
    );
    expect(result.exitCode).toBe(0);
    const payload = JSON.parse(result.stdout.trim()) as Record<string, unknown>;
    expect(payload.command).toBe("install");
    expect(payload.dryRun).toBe(true);
    expect(existsSync(join(project, "opencode.json"))).toBe(false);

    const real = await runCli(["install", "opencode", "--home", home, "--project", project], {
      env: {},
    });
    expect(real.exitCode).toBe(0);
    expect(real.stdout).toContain("opencode: installed");
    expect(existsSync(join(project, "opencode.json"))).toBe(true);

    const removed = await runCli(["uninstall", "opencode", "--home", home, "--project", project], {
      env: {},
    });
    expect(removed.exitCode).toBe(0);
    expect(removed.stdout).toContain("opencode: uninstalled");
    // `$schema` and `.opencode/skills` survive: only Cortex entries are removed.
    expect(existsSync(join(project, "opencode.json"))).toBe(true);
    const remaining = readJson(join(project, "opencode.json"));
    expect(remaining.mcp).toBeUndefined();
    expect(remaining.plugins).toBeUndefined();
    expect(remaining.plugin).toBeUndefined();
    expect(remaining.skills).toEqual([".opencode/skills"]);
    expect(remaining.$schema).toBe("https://opencode.ai/config.json");
  });

  test("rejects an unknown harness with exit code 2", async () => {
    const home = tempDir("cortex-install-bad-home-");
    const project = tempDir("cortex-install-bad-project-");
    const result = await runCli(
      ["install", "cursor", "--home", home, "--project", project],
      { env: {} },
    );
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("install target must be one of");
  });

  test("hermes py_compile + import preflight catches SyntaxError with file:line and exits non-zero", async () => {
    const home = tempDir("cortex-install-hermes-preflight-home-");
    const project = tempDir("cortex-install-hermes-preflight-project-");
    const okRun = await runCli(
      ["install", "hermes", "--home", home, "--project", project, "--json"],
      { env: { PATH: process.env.PATH } },
    );
    expect(okRun.exitCode).toBe(0);
    const pluginDir = join(home, ".hermes", "plugins", "cortex");
    const okSmoke = smokeCheckHermesPlugin(pluginDir);
    expect(okSmoke.ok).toBe(true);
    expect(okSmoke.compiled).toBe(true);
    expect(okSmoke.imported).toBe(true);
    expect(typeof okSmoke.version).toBe("string");
    // Preflight must never leave a __pycache__ directory inside the plugin dir.
    expect(existsSync(join(pluginDir, "__pycache__"))).toBe(false);

    // Inject the exact failure mode reported in the field (unescaped double quotes
    // inside __init__.py -> SyntaxError at a known line).
    const initPath = join(pluginDir, "__init__.py");
    const original = readFileSync(initPath, "utf8");
    const lines = original.split("\n");
    const brokenLineNumber = 134;
    lines[brokenLineNumber - 1] =
      '    "for "Library"/"in der Library" questions call external_mcp"';
    writeFileSync(initPath, lines.join("\n"), "utf8");
    const brokenSmoke = smokeCheckHermesPlugin(pluginDir);
    expect(brokenSmoke.ok).toBe(false);
    expect(brokenSmoke.compiled).toBe(false);
    expect(brokenSmoke.imported).toBe(false);
    expect(brokenSmoke.error).toContain("SyntaxError");
    expect(brokenSmoke.error).toContain(`__init__.py:${brokenLineNumber}`);

    // An extra stray `.py` file with a syntax error inside plugins/cortex/ survives
    // copy and causes `cortex install hermes` itself to fail preflight with exitCode 1.
    const strayBroken = join(pluginDir, "local_routing_broken.py");
    writeFileSync(strayBroken, 'NOTE = "bad "quote" here"\n', "utf8");
    const failRun = await runCli(
      ["install", "hermes", "--home", home, "--project", project],
      { env: { PATH: process.env.PATH } },
    );
    expect(failRun.exitCode).toBe(1);
    expect(failRun.stdout).toContain("preflight FAIL:");
    expect(failRun.stdout).toContain("local_routing_broken.py:1");
    expect(failRun.stderr).toContain("SyntaxError");
  });
});
