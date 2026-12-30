import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const CLI_BIN = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
const cleanupDirs: string[] = [];

afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

interface Fixture {
  home: string;
  project: string;
  store: string;
  egressDir: string;
  preload: string;
  egressLog: string;
}

function createFixture(): Fixture {
  const home = tempDir("cortex-w107-home-");
  const project = tempDir("cortex-w107-project-");
  const store = tempDir("cortex-w107-store-");
  const egressDir = tempDir("cortex-w107-egress-");

  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(
    join(home, ".claude", "settings.json"),
    `${JSON.stringify(
      {
        theme: "solarized-dark",
        hooks: {
          Notification: [
            { hooks: [{ type: "command", command: "user-owned-hook --notify" }] },
          ],
        },
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(join(home, "home-sentinel.txt"), "home sentinel\n");
  writeFileSync(join(project, "README.md"), "# isolated setup project\n");
  writeFileSync(join(project, "project-sentinel.txt"), "project sentinel\n");
  writeFileSync(join(store, "store-sentinel.txt"), "store sentinel\n");

  const egressLog = join(egressDir, "egress.log");
  const preload = join(egressDir, "block-egress.ts");
  const script = [
    'import { appendFileSync } from "node:fs";',
    'import http from "node:http";',
    'import https from "node:https";',
    "const logPath = process.env.CORTEX_EGRESS_LOG;",
    "function describe(value) {",
    "  if (typeof value === 'string') return value;",
    "  if (value instanceof URL) return value.href;",
    "  if (value && typeof value === 'object') {",
    "    if (typeof value.url === 'string') return value.url;",
    "    if (typeof value.href === 'string') return value.href;",
    "    if (typeof value.hostname === 'string') return (value.protocol ?? '') + value.hostname + (value.path ?? '');",
    "  }",
    "  return String(value);",
    "}",
    "function record(kind, value) {",
    "  if (!logPath) return;",
    "  try { appendFileSync(logPath, kind + ':' + describe(value) + '\\n'); } catch {}",
    "}",
    "if (logPath) {",
    "  const originalFetch = globalThis.fetch;",
    "  globalThis.fetch = function patchedFetch(input) {",
    "    record('fetch', input);",
    "    return Promise.reject(new Error('blocked model/network egress: ' + describe(input)));",
    "  };",
    "  for (const [label, mod] of [['http', http], ['https', https]]) {",
    "    if (!mod || typeof mod.request !== 'function') continue;",
    "    const originalRequest = mod.request;",
    "    const originalGet = mod.get;",
    "    mod.request = function patchedRequest(...args) { record(label + '.request', args[0]); return originalRequest.apply(this, args); };",
    "    if (typeof originalGet === 'function') {",
    "      mod.get = function patchedGet(...args) { record(label + '.get', args[0]); return originalGet.apply(this, args); };",
    "    }",
    "  }",
    "}",
  ].join("\n");
  writeFileSync(preload, `${script}\n`);

  return { home, project, store, egressDir, preload, egressLog };
}

function snapshotTree(root: string): Record<string, string> {
  const entries: Record<string, string> = {};
  if (!existsSync(root)) return entries;
  const visit = (dir: string): void => {
    const names = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of names) {
      const full = join(dir, entry.name);
      const rel = relative(root, full).split(sep).join("/");
      const stat = lstatSync(full);
      if (stat.isDirectory()) {
        entries[rel] = "dir";
        visit(full);
      } else if (stat.isSymbolicLink()) {
        entries[rel] = `symlink:${readlinkSync(full)}`;
      } else if (stat.isFile()) {
        const digest = createHash("sha256").update(readFileSync(full)).digest("hex");
        entries[rel] = `file:${stat.mode.toString(8)}:${digest}`;
      } else {
        entries[rel] = `other:${stat.mode.toString(8)}`;
      }
    }
  };
  visit(root);
  return entries;
}

function snapshotAll(fixture: Fixture): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [label, root] of [
    ["home", fixture.home],
    ["project", fixture.project],
    ["store", fixture.store],
  ] as const) {
    for (const [rel, value] of Object.entries(snapshotTree(root))) {
      out[`${label}/${rel}`] = value;
    }
  }
  return out;
}

interface TreeDiff {
  created: string[];
  deleted: string[];
  modified: string[];
}

function diffSnapshots(before: Record<string, string>, after: Record<string, string>): TreeDiff {
  const created = Object.keys(after).filter((key) => !(key in before)).sort();
  const deleted = Object.keys(before).filter((key) => !(key in after)).sort();
  const modified = Object.keys(before)
    .filter((key) => key in after && before[key] !== after[key])
    .sort();
  return { created, deleted, modified };
}

function isolatedEnv(fixture: Fixture): Record<string, string> {
  return {
    HOME: fixture.home,
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    LANG: process.env.LANG ?? "C.UTF-8",
    NO_COLOR: "1",
    CORTEX_DATA_DIR: fixture.store,
    CORTEX_DB: join(fixture.store, "cortex.db"),
    HERMES_HOME: join(fixture.home, ".hermes"),
    XDG_CONFIG_HOME: join(fixture.home, ".config"),
    XDG_CACHE_HOME: join(fixture.home, ".cache"),
    XDG_STATE_HOME: join(fixture.home, ".local", "state"),
    CORTEX_EGRESS_LOG: fixture.egressLog,
    HTTP_PROXY: "http://127.0.0.1:9",
    HTTPS_PROXY: "http://127.0.0.1:9",
    ALL_PROXY: "http://127.0.0.1:9",
    NO_PROXY: "",
  };
}

interface CliProcessResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  data: Record<string, any>;
}

function runCliIsolated(fixture: Fixture, argv: string[]): CliProcessResult {
  const result = spawnSync(
    process.execPath,
    ["--preload", fixture.preload, CLI_BIN, ...argv],
    {
      cwd: fixture.project,
      env: isolatedEnv(fixture),
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  if (result.error) throw result.error;
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  const jsonLine = stdout
    .trim()
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("{"))
    .pop();
  let data: Record<string, any> = {};
  if (jsonLine) {
    try {
      data = JSON.parse(jsonLine) as Record<string, any>;
    } catch {
      data = {};
    }
  }
  return { exitCode: result.status, stdout, stderr, data };
}

function setupArgs(modeFlag: string, fixture: Fixture): string[] {
  return [
    "setup",
    modeFlag,
    "--json",
    "--home",
    fixture.home,
    "--project",
    fixture.project,
  ];
}

function egressAttempts(fixture: Fixture): string[] {
  if (!existsSync(fixture.egressLog)) return [];
  return readFileSync(fixture.egressLog, "utf8")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function assertPreviewOutputIsToolsOnly(data: Record<string, any>, stdout: string): void {
  const serialized = JSON.stringify(data);
  expect(data.success).toBe(true);
  expect(serialized).not.toMatch(/"hooksEnabled"\s*:\s*true/u);
  expect(serialized).not.toMatch(/"repoSeedEnabled"\s*:\s*true/u);
  expect(serialized).not.toMatch(/\b(?:SessionStart|UserPromptSubmit|PreCompact|Stop)\b/u);
  expect(serialized).not.toMatch(/\bcortex record\b/u);
  expect(serialized).not.toMatch(/claude_code_compaction_checkpoint|claude-code-precompact/u);
  expect(stdout).not.toMatch(/\b(?:SessionStart|UserPromptSubmit|PreCompact)\b/u);
}

function assertZeroWrites(fixture: Fixture, before: Record<string, string>, label: string): void {
  const after = snapshotAll(fixture);
  const diff = diffSnapshots(before, after);
  expect({ label, diff }).toEqual({ label, diff: { created: [], deleted: [], modified: [] } });
}

function walkFiles(root: string): string[] {
  const out: string[] = [];
  if (!existsSync(root)) return out;
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile()) out.push(full);
    }
  };
  visit(root);
  return out;
}

function assertNoHostHooksOrModelEgress(fixture: Fixture): void {
  expect(egressAttempts(fixture)).toEqual([]);

  const settingsPath = join(fixture.home, ".claude", "settings.json");
  const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, any>;
  expect(settings.theme).toBe("solarized-dark");
  expect(settings.hooks).toEqual({
    Notification: [{ hooks: [{ type: "command", command: "user-owned-hook --notify" }] }],
  });

  const forbiddenEvents = new Set(["SessionStart", "UserPromptSubmit", "PreCompact", "Stop"]);
  const hookCommands: string[] = [];
  const jsonContents: string[] = [];
  for (const root of [fixture.home, fixture.project, fixture.store]) {
    for (const file of walkFiles(root)) {
      if (!file.endsWith(".json")) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(file, "utf8"));
      } catch {
        continue;
      }
      jsonContents.push(`${file}\n${JSON.stringify(parsed)}`);
      const visit = (node: unknown): void => {
        if (Array.isArray(node)) {
          for (const item of node) visit(item);
          return;
        }
        if (node === null || typeof node !== "object") return;
        const record = node as Record<string, unknown>;
        for (const [key, value] of Object.entries(record)) {
          if (key === "hooks" && value !== null && typeof value === "object" && !Array.isArray(value)) {
            for (const [event, groups] of Object.entries(value as Record<string, unknown>)) {
              if (forbiddenEvents.has(event)) hookCommands.push(`${file}:${event}`);
              if (Array.isArray(groups)) {
                for (const group of groups) {
                  if (group && typeof group === "object" && Array.isArray((group as any).hooks)) {
                    for (const hook of (group as any).hooks) {
                      if (hook && typeof hook.command === "string") {
                        hookCommands.push(`${file}:${hook.command}`);
                      }
                    }
                  }
                }
              }
            }
          }
          visit(value);
        }
      };
      visit(parsed);
    }
  }
  const cortexHookCommands = hookCommands.filter((entry) =>
    /\bcortex\s+(?:recall|record)\b/u.test(entry) ||
    /^(?:.*:(?:SessionStart|UserPromptSubmit|PreCompact|Stop))$/u.test(entry),
  );
  expect(cortexHookCommands).toEqual([]);
  expect(jsonContents.join("\n")).not.toMatch(/claude_code_compaction_checkpoint|claude-code-precompact/u);

  const repoSeedPath = join(fixture.project, ".cortex", "repo-seed.json");
  expect(existsSync(repoSeedPath)).toBe(false);
  const homeRepoSeedPath = join(fixture.home, ".cortex", "repo-seed.json");
  expect(existsSync(homeRepoSeedPath)).toBe(false);

  const egressMarkers = [
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "api.openai.com",
    "api.anthropic.com",
    "generativelanguage.googleapis.com",
  ];
  for (const root of [fixture.home, fixture.project, fixture.store]) {
    for (const file of walkFiles(root)) {
      const text = readFileSync(file, "utf8");
      for (const marker of egressMarkers) {
        expect({ file, marker, hasMarker: text.includes(marker) }).toEqual({
          file,
          marker,
          hasMarker: false,
        });
      }
    }
  }
}

describe("w107 p107-25 setup preview negative", () => {
  test("cortex setup --preview exits 0 and creates, modifies or deletes nothing in HOME, project or store", () => {
    const fixture = createFixture();
    const before = snapshotAll(fixture);
    expect(Object.keys(before).length).toBeGreaterThanOrEqual(5);
    const preview = runCliIsolated(fixture, setupArgs("--preview", fixture));
    assertZeroWrites(fixture, before, "setup --preview");
    expect(preview.exitCode).toBe(0);
    assertPreviewOutputIsToolsOnly(preview.data, preview.stdout);
    expect(egressAttempts(fixture)).toEqual([]);
  });

  test("cortex setup --preview=true exits 0 and creates, modifies or deletes nothing in HOME, project or store", () => {
    const fixture = createFixture();
    const before = snapshotAll(fixture);
    const preview = runCliIsolated(fixture, setupArgs("--preview=true", fixture));
    assertZeroWrites(fixture, before, "setup --preview=true");
    expect(preview.exitCode).toBe(0);
    assertPreviewOutputIsToolsOnly(preview.data, preview.stdout);
    expect(egressAttempts(fixture)).toEqual([]);
  });

  test("tools-only default apply writes the planned MCP config but zero host capture hooks, zero repo seed and zero model egress", () => {
    const fixture = createFixture();
    const before = snapshotAll(fixture);

    const previewBefore = runCliIsolated(fixture, setupArgs("--preview", fixture));
    assertZeroWrites(fixture, before, "pre-apply preview");
    expect(previewBefore.exitCode).toBe(0);
    assertPreviewOutputIsToolsOnly(previewBefore.data, previewBefore.stdout);

    const apply = runCliIsolated(fixture, setupArgs("--apply", fixture));
    expect(apply.exitCode).toBe(0);
    expect(apply.data.success).toBe(true);

    const afterApply = snapshotAll(fixture);
    const applied = diffSnapshots(before, afterApply);
    expect(applied.created.length + applied.modified.length).toBeGreaterThan(0);
    expect(
      [...applied.created, ...applied.modified].some((path) => path.endsWith(".mcp.json")),
    ).toBe(true);
    expect(egressAttempts(fixture)).toEqual([]);
    assertNoHostHooksOrModelEgress(fixture);

    const beforeSecondPreview = snapshotAll(fixture);
    const previewAfter = runCliIsolated(fixture, setupArgs("--preview", fixture));
    assertZeroWrites(fixture, beforeSecondPreview, "post-apply preview");
    expect(previewAfter.exitCode).toBe(0);
    assertPreviewOutputIsToolsOnly(previewAfter.data, previewAfter.stdout);
    expect(egressAttempts(fixture)).toEqual([]);
  });
});
