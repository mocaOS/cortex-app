/**
 * Wave 107 p107-18 — independent positive control for ownership-aware setup
 * and uninstall. Runs the real CLI against a disposable HOME + project with
 * canonical pre-seeded user files, including user-authored Claude hooks.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

const CLI_BIN = resolve(import.meta.dir, "..", "src", "bin.ts");
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) (cleanups.pop() as () => void)();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeCanonicalJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function readJson(path: string): Record<string, any> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, any>;
}

const USER_HOOKS = {
  SessionStart: [
    { hooks: [{ type: "command", command: "echo user-session", timeout: 5 }] },
  ],
  Stop: [
    { hooks: [{ type: "command", command: "echo user-stop", timeout: 5 }] },
  ],
  Notification: [
    { hooks: [{ type: "command", command: "echo user-notification", timeout: 5 }] },
  ],
};

function captureTree(home: string, project: string): Record<string, string> {
  const entries: Record<string, string> = {};
  const walk = (root: string, label: string): void => {
    if (!existsSync(root)) return;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const full = join(root, entry.name);
      if (entry.isDirectory()) {
        walk(full, label);
      } else if (entry.isFile()) {
        const key = `${label}/${relative(root, full)}`;
        entries[key] = readFileSync(full).toString("base64");
      }
    }
  };
  walk(home, "home");
  walk(project, "project");
  return entries;
}

function expectSameTree(
  actual: Record<string, string>,
  expected: Record<string, string>,
): void {
  expect(Object.keys(actual).sort()).toEqual(Object.keys(expected).sort());
  for (const key of Object.keys(expected).sort()) {
    expect(actual[key]).toBe(expected[key]);
  }
}

function runCortex(
  argv: string[],
  roots: { home: string; project: string },
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(
    process.execPath,
    ["--no-env-file", CLI_BIN, ...argv, "--json"],
    {
      cwd: roots.project,
      env: {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        HOME: roots.home,
        TMPDIR: process.env.TMPDIR ?? tmpdir(),
        NO_COLOR: "1",
      },
      encoding: "utf8",
      input: "",
      timeout: 60_000,
    },
  );
  if (result.error) throw result.error;
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function expectUserHooksIntact(settingsPath: string): void {
  const settings = readJson(settingsPath);
  const serialized = JSON.stringify(settings.hooks ?? {});
  expect(serialized).toContain("echo user-session");
  expect(serialized).toContain("echo user-stop");
  expect(serialized).toContain("echo user-notification");
}

describe("p107-18 ownership-aware setup/uninstall positive control", () => {
  test("setup --apply is idempotent, uninstall --preview writes nothing, uninstall restores every original byte", () => {
    const home = tempDir("p107-18-home-");
    const project = tempDir("p107-18-project-");

    // Seed disposable HOME (and its disposable project) with canonical
    // user-authored config. Canonical JSON keeps byte-for-byte equality a
    // property of ownership restoration, not whitespace luck.
    const settingsPath = join(home, ".claude", "settings.json");
    const userSettings = {
      theme: "dark",
      permissions: { allow: ["Bash(git status)"] },
      hooks: USER_HOOKS,
    };
    const userMcp = {
      mcpServers: { github: { type: "stdio", command: "github-mcp" } },
      customTopLevel: true,
    };
    const userProjectOpencode = {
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
    };
    const userHomeOpencode = {
      theme: "system",
      mcp: {
        servers: {
          user: { type: "remote", url: "https://example.com/user/mcp" },
        },
      },
    };
    const userOpenclaw = {
      agents: { builder: { model: "anthropic/claude-sonnet-4" } },
      channels: { slack: { enabled: true } },
      mcp: { servers: { other: { command: "other-mcp" } } },
      skills: { entries: { other: { enabled: true, env: { OTHER: "1" } } } },
    };
    const userPiSettings = {
      theme: "light",
      extensions: ["@other/extension"],
    };
    const userPiMcp = {
      mcpServers: { other: { command: "other-mcp" } },
    };
    const userHermesSidecar = {
      cli: "/usr/local/bin/cortex",
      timeout_s: 5,
      custom_note: "keep-me",
    };

    writeCanonicalJson(settingsPath, userSettings);
    writeCanonicalJson(join(project, ".mcp.json"), userMcp);
    writeCanonicalJson(join(project, "opencode.json"), userProjectOpencode);
    writeCanonicalJson(join(home, ".config", "opencode", "opencode.json"), userHomeOpencode);
    writeCanonicalJson(join(home, ".openclaw", "openclaw.json"), userOpenclaw);
    writeCanonicalJson(join(project, ".pi", "settings.json"), userPiSettings);
    writeCanonicalJson(join(project, ".pi", "mcp.json"), userPiMcp);
    writeCanonicalJson(join(home, ".pi", "settings.json"), userPiSettings);
    writeCanonicalJson(join(home, ".hermes", "cortex.json"), userHermesSidecar);

    const original = captureTree(home, project);
    const roots = { home, project };

    // 1. First setup --apply must perform real tool wiring.
    const firstApply = runCortex(["setup", "--apply"], roots);
    expect(firstApply.status).toBe(0);
    const afterFirstApply = captureTree(home, project);
    expect(afterFirstApply["project/.mcp.json"]).not.toBe(original["project/.mcp.json"]);
    expect(readJson(join(project, ".mcp.json")).mcpServers?.cortex).toBeDefined();
    expectUserHooksIntact(settingsPath);

    // 2. Second setup --apply is a byte-identical no-op (idempotent).
    const secondApply = runCortex(["setup", "--apply"], roots);
    expect(secondApply.status).toBe(0);
    const afterSecondApply = captureTree(home, project);
    expectSameTree(afterSecondApply, afterFirstApply);
    expectUserHooksIntact(settingsPath);

    // 3. uninstall --preview must write nothing at all (no config or backup).
    const preview = runCortex(["uninstall", "--preview"], roots);
    expect(preview.status).toBe(0);
    const afterPreview = captureTree(home, project);
    expectSameTree(afterPreview, afterSecondApply);
    expect(readJson(join(project, ".mcp.json")).mcpServers?.cortex).toBeDefined();
    expectUserHooksIntact(settingsPath);

    // 4. uninstall restores every pre-existing file byte-for-byte, including
    // the user's hook while removing only Cortex-owned entries.
    const uninstall = runCortex(["uninstall"], roots);
    expect(uninstall.status).toBe(0);
    const afterUninstall = captureTree(home, project);
    for (const [key, bytes] of Object.entries(original)) {
      expect(afterUninstall[key]).toBe(bytes);
    }

    // Explicit hook + ownership assertions in addition to raw byte equality.
    expectUserHooksIntact(settingsPath);
    expect(readJson(settingsPath).hooks).toEqual(USER_HOOKS);
    const finalMcp = readJson(join(project, ".mcp.json"));
    expect(finalMcp).toEqual(userMcp);
    expect(finalMcp.mcpServers.cortex).toBeUndefined();
    expect(finalMcp.mcpServers["cortex-local"]).toBeUndefined();

    const finalOpencode = readJson(join(project, "opencode.json"));
    expect(finalOpencode).toEqual(userProjectOpencode);
    expect(finalOpencode.plugins).toBeUndefined();
    expect(finalOpencode.plugin).toEqual(["@other/existing-plugin"]);

    const finalOpenclaw = readJson(join(home, ".openclaw", "openclaw.json"));
    expect(finalOpenclaw).toEqual(userOpenclaw);
    const finalPiSettings = readJson(join(project, ".pi", "settings.json"));
    expect(finalPiSettings).toEqual(userPiSettings);
    const finalPiMcp = readJson(join(project, ".pi", "mcp.json"));
    expect(finalPiMcp).toEqual(userPiMcp);
    const finalHermes = readJson(join(home, ".hermes", "cortex.json"));
    expect(finalHermes).toEqual(userHermesSidecar);
    expect(existsSync(join(home, ".hermes", "plugins", "cortex", "__init__.py"))).toBe(false);
  });
});
