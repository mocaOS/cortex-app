/**
 * Wave 114 p114-23 — independent positive control for multi-host install hardening.
 * Exercises every host installer via installHarness/uninstallHarness against
 * populated disposable HOME/project configs: real wiring, byte/structural
 * idempotency on second install with zero duplicate entries, preservation of all
 * unrelated user keys/hooks/MCP servers, and clean user-only uninstall.
 * In this snapshot the host installers are all dispatched from
 * packages/cli/src/installer.ts (there is no src/host-install directory).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';

import {
  CORTEX_BACKUP_SUFFIX,
  CORTEX_DEFAULT_BASE_URL,
  CORTEX_OPENCODE_PLUGIN,
  CORTEX_PI_EXTENSION,
  HERMES_PROVIDER_FILES,
  SUPPORTED_HARNESSES,
  installHarness,
  uninstallHarness,
  type HarnessInstallOptions,
  type HarnessInstallReport,
  type SupportedHarness,
} from '../src/installer.ts';

const NL = String.fromCharCode(10);
const DQ = String.fromCharCode(34);
const CORTEX_MANAGED_MARKER = 'cortex/p96-setup@1';
const CORTEX_MCP_URL = `${CORTEX_DEFAULT_BASE_URL}/mcp`;
const CORTEX_KEY_NEEDLE = `${DQ}cortex${DQ}:`;
const CORTEX_LOCAL_KEY_NEEDLE = `${DQ}cortex-local${DQ}:`;

const USER_CLAUDE_SETTINGS = {
  theme: 'dark',
  permissions: { allow: ['Bash(git status)'], deny: ['Bash(rm -rf *)'] },
  hooks: {
    SessionStart: [
      { matcher: 'startup', hooks: [{ type: 'command', command: 'echo user-session', timeout: 5 }] },
    ],
    Stop: [{ hooks: [{ type: 'command', command: 'echo user-stop', timeout: 5 }] }],
    Notification: [
      { hooks: [{ type: 'command', command: 'echo user-notification', timeout: 5 }] },
    ],
  },
  userOnly: { featureFlag: true, nested: [1, 2, 3] },
};

const USER_CLAUDE_MCP = {
  mcpServers: {
    github: {
      type: 'stdio',
      command: 'github-mcp',
      args: ['--stdio'],
      env: { GH_TOKEN: '${GH_TOKEN}' },
    },
    docs: {
      type: 'http',
      url: 'https://example.com/docs/mcp',
      headers: { Authorization: 'Bearer user-token' },
    },
  },
  customTopLevel: { keep: true, tags: ['alpha', 'beta'] },
};

const USER_OPENCODE_PROJECT = {
  '$schema': 'https://example.com/custom.json',
  model: 'anthropic/claude-sonnet-4',
  provider: { anthropic: { options: { apiKey: '{env:ANTHROPIC_API_KEY}' } } },
  mcp: {
    servers: {
      github: {
        type: 'remote',
        url: 'https://example.com/github/mcp',
        headers: { Authorization: 'Bearer github-user' },
      },
    },
  },
  plugins: ['@other/existing-plugin'],
  skills: ['.opencode/skills', './team-skills'],
  permissions: [{ action: 'tool', resource: 'github_*', effect: 'allow' }],
  userOnly: { customPrompt: 'keep me' },
};

const USER_OPENCODE_HOME = {
  theme: 'system',
  mcp: { servers: { user: { type: 'remote', url: 'https://example.com/user/mcp' } } },
  userOnly: { untouched: true },
};

const USER_OPENCLAW = {
  agents: { builder: { model: 'anthropic/claude-sonnet-4', temperature: 0.2 } },
  channels: { slack: { enabled: true, channel: 'cortex' } },
  mcp: {
    servers: {
      other: { command: 'other-mcp', args: ['--verbose'], env: { OTHER: '1' } },
    },
  },
  skills: {
    entries: { other: { enabled: true, env: { OTHER: '1', OTHER_URL: 'https://example.com' } } },
  },
  userOnly: { theme: 'nord' },
};

const USER_PI_SETTINGS = {
  theme: 'light',
  extensions: ['@other/extension'],
  userOnly: { key: 'value' },
};

const USER_PI_MCP = {
  mcpServers: { other: { command: 'other-mcp', args: ['--stdio'] } },
  custom: { keep: true },
};

const USER_HERMES_SIDECAR = {
  cli: '/usr/local/bin/cortex',
  timeout_s: 5,
  custom_note: 'keep-me',
  nested: { a: 1, b: ['x', 'y'] },
};

interface Fixture {
  root: string;
  home: string;
  project: string;
  paths: {
    claudeSettings: string;
    claudeMcp: string;
    opencodeProject: string;
    opencodeUser: string;
    openclaw: string;
    piSettings: string;
    piMcp: string;
    piContinuity: string;
    hermesSidecar: string;
    hermesPluginDir: string;
    hermesStatus: string;
    hermesUserNotes: string;
  };
  originals: Map<string, string>;
  ownerByPath: Map<string, string>;
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup !== undefined) cleanup();
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeCanonicalJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}${NL}`, 'utf8');
}

function readJson(path: string): Record<string, any> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, any>;
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let from = 0;
  for (;;) {
    const found = haystack.indexOf(needle, from);
    if (found === -1) return count;
    count += 1;
    from = found + needle.length;
  }
}

function captureTree(home: string, project: string): Record<string, string> {
  const entries: Record<string, string> = {};
  const walk = (root: string, label: string): void => {
    if (!existsSync(root)) return;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const full = join(root, entry.name);
      if (entry.isDirectory()) {
        walk(full, label);
      } else if (entry.isFile()) {
        entries[`${label}/${relative(root, full)}`] = readFileSync(full).toString('base64');
      }
    }
  };
  walk(home, 'home');
  walk(project, 'project');
  return entries;
}

function createFixture(): Fixture {
  const root = tempDir('p114-23-');
  const home = join(root, 'home');
  const project = join(root, 'project');
  mkdirSync(join(home, '.claude'), { recursive: true });
  mkdirSync(project, { recursive: true });
  const paths = {
    claudeSettings: join(home, '.claude', 'settings.json'),
    claudeMcp: join(project, '.mcp.json'),
    opencodeProject: join(project, 'opencode.json'),
    opencodeUser: join(home, '.config', 'opencode', 'opencode.json'),
    openclaw: join(home, '.openclaw', 'openclaw.json'),
    piSettings: join(project, '.pi', 'settings.json'),
    piMcp: join(project, '.pi', 'mcp.json'),
    piContinuity: join(home, '.cortex', 'pi-continuity.json'),
    hermesSidecar: join(home, '.hermes', 'cortex.json'),
    hermesPluginDir: join(home, '.hermes', 'plugins', 'cortex'),
    hermesStatus: join(home, '.hermes', 'plugins', 'cortex', 'status.json'),
    hermesUserNotes: join(home, '.hermes', 'plugins', 'cortex', 'user-notes.txt'),
  };
  writeCanonicalJson(paths.claudeSettings, USER_CLAUDE_SETTINGS);
  writeCanonicalJson(paths.claudeMcp, USER_CLAUDE_MCP);
  writeCanonicalJson(paths.opencodeProject, USER_OPENCODE_PROJECT);
  writeCanonicalJson(paths.opencodeUser, USER_OPENCODE_HOME);
  writeCanonicalJson(paths.openclaw, USER_OPENCLAW);
  writeCanonicalJson(paths.piSettings, USER_PI_SETTINGS);
  writeCanonicalJson(paths.piMcp, USER_PI_MCP);
  writeCanonicalJson(paths.hermesSidecar, USER_HERMES_SIDECAR);
  mkdirSync(paths.hermesPluginDir, { recursive: true });
  writeFileSync(paths.hermesUserNotes, `user-owned hermes plugin note${NL}`, 'utf8');
  const ownerByPath = new Map<string, string>([
    [paths.claudeSettings, 'claude-code'],
    [paths.claudeMcp, 'claude-code'],
    [paths.opencodeProject, 'opencode'],
    [paths.opencodeUser, 'opencode-user'],
    [paths.openclaw, 'openclaw'],
    [paths.piSettings, 'pi'],
    [paths.piMcp, 'pi'],
    [paths.hermesSidecar, 'hermes'],
    [paths.hermesUserNotes, 'hermes-user'],
  ]);
  const originals = new Map<string, string>();
  for (const path of ownerByPath.keys()) {
    originals.set(path, readFileSync(path, 'utf8'));
  }
  return { root, home, project, paths, originals, ownerByPath };
}

function fixtureOptions(f: Fixture): HarnessInstallOptions {
  return {
    homeDir: f.home,
    projectDir: f.project,
    continuity: true,
    stopCheckpoint: true,
  };
}

function reportFor(reports: HarnessInstallReport[], harness: string): HarnessInstallReport {
  const report = reports.find((entry) => entry.harness === harness);
  if (report === undefined) throw new Error(`missing report for ${harness}`);
  return report;
}

function expectedFirstActions(harness: SupportedHarness): string[] {
  switch (harness) {
    case 'claude-code':
      return ['update', 'update'];
    case 'opencode':
      return ['update'];
    case 'openclaw':
      return ['update'];
    case 'pi':
      return ['update', 'update', 'create'];
    case 'hermes':
      return ['update', 'create', ...HERMES_PROVIDER_FILES.map(() => 'create')];
  }
}

function expectedFirstPaths(harness: SupportedHarness, f: Fixture): string[] {
  switch (harness) {
    case 'claude-code':
      return [f.paths.claudeMcp, f.paths.claudeSettings];
    case 'opencode':
      return [f.paths.opencodeProject];
    case 'openclaw':
      return [f.paths.openclaw];
    case 'pi':
      return [f.paths.piSettings, f.paths.piMcp, f.paths.piContinuity];
    case 'hermes':
      return [
        f.paths.hermesSidecar,
        f.paths.hermesStatus,
        ...HERMES_PROVIDER_FILES.map((file) => join(f.paths.hermesPluginDir, file)),
      ];
  }
}

function assertFirstInstallPlan(
  harness: SupportedHarness,
  report: HarnessInstallReport,
  f: Fixture,
): void {
  expect(report.harness).toBe(harness);
  expect(report.detected).toBe(true);
  expect(report.installed).toBe(true);
  expect(report.files.map((file) => file.path)).toEqual(expectedFirstPaths(harness, f));
  expect(report.files.map((file) => file.action)).toEqual(expectedFirstActions(harness) as any);
  for (const file of report.files) {
    if (file.action === 'update') {
      expect(typeof file.backupPath).toBe('string');
      const backupPath = file.backupPath as string;
      expect(backupPath).toBe(`${file.path}${CORTEX_BACKUP_SUFFIX}`);
      expect(f.originals.has(file.path)).toBe(true);
      expect(readFileSync(backupPath, 'utf8')).toBe(f.originals.get(file.path) as string);
    } else if (file.action === 'create') {
      expect(file.backupPath).toBeUndefined();
    }
  }
  if (harness === 'hermes') {
    expect(report.smoke?.ok).toBe(true);
    expect(report.smoke?.compiled).toBe(true);
    expect(report.smoke?.imported).toBe(true);
  }
}

function assertHostWired(f: Fixture, harness: SupportedHarness): void {
  if (harness === 'claude-code') {
    const settings = readJson(f.paths.claudeSettings);
    const hooks = settings.hooks as Record<string, any[]>;
    const sessionGroups = hooks.SessionStart ?? [];
    expect(sessionGroups).toHaveLength(2);
    expect(sessionGroups.filter((group) => group?.managedBy === CORTEX_MANAGED_MARKER)).toHaveLength(1);
    expect(JSON.stringify(sessionGroups)).toContain('project standing brief');
    expect(hooks.UserPromptSubmit).toHaveLength(1);
    expect(JSON.stringify(hooks.UserPromptSubmit?.[0])).toContain('cortex recall');
    expect(hooks.PreCompact).toHaveLength(1);
    expect(JSON.stringify(hooks.PreCompact?.[0])).toContain('claude_code_compaction_checkpoint');
    expect(hooks.Stop).toHaveLength(2);
    expect(hooks.Stop!.filter((group) => group?.managedBy === CORTEX_MANAGED_MARKER)).toHaveLength(1);
    expect(JSON.stringify(hooks.Stop)).toContain('claude_code_session_checkpoint');
    expect(hooks.Notification).toHaveLength(1);
    const mcp = readJson(f.paths.claudeMcp);
    const servers = mcp.mcpServers as Record<string, any>;
    expect(Object.keys(servers).sort()).toEqual(['cortex', 'cortex-local', 'docs', 'github']);
    expect(servers.cortex).toMatchObject({ type: 'http', url: CORTEX_MCP_URL, timeout: 600000 });
    expect(servers['cortex-local']?.command).toBe('npx');
    const text = readFileSync(f.paths.claudeMcp, 'utf8');
    expect(countOccurrences(text, CORTEX_KEY_NEEDLE)).toBe(1);
    expect(countOccurrences(text, CORTEX_LOCAL_KEY_NEEDLE)).toBe(1);
    return;
  }
  if (harness === 'opencode') {
    const doc = readJson(f.paths.opencodeProject);
    expect(doc.plugins).toEqual(['@other/existing-plugin', CORTEX_OPENCODE_PLUGIN]);
    expect(doc.skills).toEqual(['.opencode/skills', './team-skills']);
    const servers = doc.mcp.servers as Record<string, any>;
    expect(Object.keys(servers).sort()).toEqual(['cortex', 'cortex-local', 'github']);
    expect(servers.cortex).toMatchObject({
      type: 'remote',
      url: CORTEX_MCP_URL,
      oauth: false,
      headers: { 'X-API-Key': '{env:CORTEX_API_KEY}' },
    });
    expect(servers['cortex-local']?.command).toEqual([
      'npx',
      '-y',
      '@mocaos/cortex-mcp',
      '--db',
      join(f.home, '.cortex', 'cortex.db'),
      '--scope',
      'scope:private',
    ]);
    const text = readFileSync(f.paths.opencodeProject, 'utf8');
    expect(countOccurrences(text, `${DQ}${CORTEX_OPENCODE_PLUGIN}${DQ}`)).toBe(1);
    expect(countOccurrences(text, CORTEX_KEY_NEEDLE)).toBe(1);
    expect(countOccurrences(text, CORTEX_LOCAL_KEY_NEEDLE)).toBe(1);
    return;
  }
  if (harness === 'openclaw') {
    const doc = readJson(f.paths.openclaw);
    const servers = doc.mcp.servers as Record<string, any>;
    expect(Object.keys(servers).sort()).toEqual(['cortex', 'cortex-local', 'other']);
    expect(servers.cortex).toMatchObject({
      transport: 'streamable-http',
      url: CORTEX_MCP_URL,
      headers: { 'X-API-Key': '${CORTEX_API_KEY}' },
    });
    expect(servers['cortex-local']?.command).toBe('npx');
    const entries = doc.skills.entries as Record<string, any>;
    expect(Object.keys(entries).sort()).toEqual(['cortex', 'other']);
    expect(entries.cortex).toMatchObject({
      enabled: true,
      env: {
        CORTEX_URL: CORTEX_DEFAULT_BASE_URL,
        CORTEX_API_KEY: '${CORTEX_API_KEY}',
        CORTEX_SCOPE: 'private',
      },
    });
    const text = readFileSync(f.paths.openclaw, 'utf8');
    expect(countOccurrences(text, CORTEX_KEY_NEEDLE)).toBe(2);
    expect(countOccurrences(text, CORTEX_LOCAL_KEY_NEEDLE)).toBe(1);
    return;
  }
  if (harness === 'pi') {
    const settings = readJson(f.paths.piSettings);
    expect(settings.extensions).toEqual(['@other/extension', CORTEX_PI_EXTENSION]);
    const settingsText = readFileSync(f.paths.piSettings, 'utf8');
    expect(countOccurrences(settingsText, `${DQ}${CORTEX_PI_EXTENSION}${DQ}`)).toBe(1);
    const mcp = readJson(f.paths.piMcp);
    const servers = mcp.mcpServers as Record<string, any>;
    expect(Object.keys(servers).sort()).toEqual(['cortex', 'cortex-local', 'other']);
    expect(servers.cortex).toMatchObject({
      url: CORTEX_MCP_URL,
      exposure: 'direct',
      headers: { 'X-API-Key': '${CORTEX_API_KEY}' },
    });
    expect(servers['cortex-local']?.command).toBe('npx');
    const mcpText = readFileSync(f.paths.piMcp, 'utf8');
    expect(countOccurrences(mcpText, CORTEX_KEY_NEEDLE)).toBe(1);
    expect(countOccurrences(mcpText, CORTEX_LOCAL_KEY_NEEDLE)).toBe(1);
    expect(existsSync(f.paths.piContinuity)).toBe(true);
    const sidecar = readJson(f.paths.piContinuity);
    expect(sidecar).toMatchObject({
      enabled: true,
      daemonUrl: CORTEX_DEFAULT_BASE_URL,
      scopeId: 'scope:private',
    });
    expect(statSync(f.paths.piContinuity).mode & 0o777).toBe(0o600);
    return;
  }
  const sidecar = readJson(f.paths.hermesSidecar);
  expect(sidecar.url).toBe(CORTEX_DEFAULT_BASE_URL);
  expect(sidecar.scope).toBeUndefined();
  expect(sidecar.continuity_enabled).toBe(true);
  expect(sidecar.continuity_task_key).toBe('task:shared');
  expect(sidecar.continuity_cursor_path).toBe('cortex/continuity-cursor.json');
  expect(statSync(f.paths.hermesSidecar).mode & 0o777).toBe(0o600);
  const status = readJson(f.paths.hermesStatus);
  expect(status.provider).toBe('cortex');
  expect(status.url).toBe(CORTEX_DEFAULT_BASE_URL);
  expect(status.entry).toBe('__init__.py');
  expect(status.status).toBe('available');
  expect(status.scope).toBeUndefined();
  expect(status.files).toEqual([...HERMES_PROVIDER_FILES]);
  expect(new Set(status.files as string[]).size).toBe(HERMES_PROVIDER_FILES.length);
  expect(status.install_smoke).toEqual({ ok: true, detail: 'provider_import_ok' });
  expect(statSync(f.paths.hermesStatus).mode & 0o777).toBe(0o600);
  for (const file of HERMES_PROVIDER_FILES) {
    const path = join(f.paths.hermesPluginDir, file);
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, 'utf8').length).toBeGreaterThan(0);
  }
  expect(existsSync(join(f.paths.hermesPluginDir, '__pycache__'))).toBe(false);
}

function assertNoDuplicateCortexEntriesFor(harness: SupportedHarness, f: Fixture): void {
  if (harness === 'claude-code') {
    const hooks = readJson(f.paths.claudeSettings).hooks as Record<string, any[]>;
    expect(hooks.SessionStart!.filter((group) => group?.managedBy === CORTEX_MANAGED_MARKER)).toHaveLength(1);
    expect(hooks.Stop!.filter((group) => group?.managedBy === CORTEX_MANAGED_MARKER)).toHaveLength(1);
    expect(hooks.UserPromptSubmit).toHaveLength(1);
    expect(hooks.PreCompact).toHaveLength(1);
    const text = readFileSync(f.paths.claudeMcp, 'utf8');
    expect(countOccurrences(text, CORTEX_KEY_NEEDLE)).toBe(1);
    expect(countOccurrences(text, CORTEX_LOCAL_KEY_NEEDLE)).toBe(1);
    return;
  }
  if (harness === 'opencode') {
    const doc = readJson(f.paths.opencodeProject);
    expect(doc.plugins.filter((entry: string) => entry === CORTEX_OPENCODE_PLUGIN)).toHaveLength(1);
    const text = readFileSync(f.paths.opencodeProject, 'utf8');
    expect(countOccurrences(text, `${DQ}${CORTEX_OPENCODE_PLUGIN}${DQ}`)).toBe(1);
    expect(countOccurrences(text, CORTEX_KEY_NEEDLE)).toBe(1);
    expect(countOccurrences(text, CORTEX_LOCAL_KEY_NEEDLE)).toBe(1);
    return;
  }
  if (harness === 'openclaw') {
    const doc = readJson(f.paths.openclaw);
    expect(Object.keys(doc.mcp.servers).filter((key) => key === 'cortex' || key === 'cortex-local')).toHaveLength(2);
    expect(Object.keys(doc.skills.entries).filter((key) => key === 'cortex')).toHaveLength(1);
    const text = readFileSync(f.paths.openclaw, 'utf8');
    expect(countOccurrences(text, CORTEX_KEY_NEEDLE)).toBe(2);
    expect(countOccurrences(text, CORTEX_LOCAL_KEY_NEEDLE)).toBe(1);
    return;
  }
  if (harness === 'pi') {
    const settings = readJson(f.paths.piSettings);
    expect(settings.extensions.filter((entry: string) => entry === CORTEX_PI_EXTENSION)).toHaveLength(1);
    const settingsText = readFileSync(f.paths.piSettings, 'utf8');
    expect(countOccurrences(settingsText, `${DQ}${CORTEX_PI_EXTENSION}${DQ}`)).toBe(1);
    const mcpText = readFileSync(f.paths.piMcp, 'utf8');
    expect(countOccurrences(mcpText, CORTEX_KEY_NEEDLE)).toBe(1);
    expect(countOccurrences(mcpText, CORTEX_LOCAL_KEY_NEEDLE)).toBe(1);
    return;
  }
  const status = readJson(f.paths.hermesStatus);
  const files = status.files as string[];
  expect(files).toEqual([...HERMES_PROVIDER_FILES]);
  expect(new Set(files).size).toBe(files.length);
}

function assertUserDataIntact(f: Fixture): void {
  const claudeSettings = readJson(f.paths.claudeSettings);
  expect(claudeSettings.theme).toBe(USER_CLAUDE_SETTINGS.theme);
  expect(claudeSettings.permissions).toEqual(USER_CLAUDE_SETTINGS.permissions);
  expect(claudeSettings.userOnly).toEqual(USER_CLAUDE_SETTINGS.userOnly);
  const hooks = claudeSettings.hooks as Record<string, any[]>;
  expect(hooks.SessionStart).toContainEqual(USER_CLAUDE_SETTINGS.hooks.SessionStart[0]!);
  expect(hooks.Stop).toContainEqual(USER_CLAUDE_SETTINGS.hooks.Stop[0]!);
  expect(hooks.Notification).toEqual(USER_CLAUDE_SETTINGS.hooks.Notification);
  const claudeMcp = readJson(f.paths.claudeMcp);
  expect(claudeMcp.mcpServers.github).toEqual(USER_CLAUDE_MCP.mcpServers.github);
  expect(claudeMcp.mcpServers.docs).toEqual(USER_CLAUDE_MCP.mcpServers.docs);
  expect(claudeMcp.customTopLevel).toEqual(USER_CLAUDE_MCP.customTopLevel);

  const opencode = readJson(f.paths.opencodeProject);
  expect(opencode['$schema']).toBe(USER_OPENCODE_PROJECT['$schema']);
  expect(opencode.model).toBe(USER_OPENCODE_PROJECT.model);
  expect(opencode.provider).toEqual(USER_OPENCODE_PROJECT.provider);
  expect(opencode.permissions).toEqual(USER_OPENCODE_PROJECT.permissions);
  expect(opencode.userOnly).toEqual(USER_OPENCODE_PROJECT.userOnly);
  expect(opencode.mcp.servers.github).toEqual(USER_OPENCODE_PROJECT.mcp.servers.github);
  expect(opencode.plugins.filter((entry: string) => entry === '@other/existing-plugin')).toHaveLength(1);
  expect(opencode.skills).toContain('.opencode/skills');
  expect(opencode.skills).toContain('./team-skills');
  expect(readFileSync(f.paths.opencodeUser, 'utf8')).toBe(f.originals.get(f.paths.opencodeUser) as string);

  const openclaw = readJson(f.paths.openclaw);
  expect(openclaw.agents).toEqual(USER_OPENCLAW.agents);
  expect(openclaw.channels).toEqual(USER_OPENCLAW.channels);
  expect(openclaw.userOnly).toEqual(USER_OPENCLAW.userOnly);
  expect(openclaw.mcp.servers.other).toEqual(USER_OPENCLAW.mcp.servers.other);
  expect(openclaw.skills.entries.other).toEqual(USER_OPENCLAW.skills.entries.other);

  const piSettings = readJson(f.paths.piSettings);
  expect(piSettings.theme).toBe(USER_PI_SETTINGS.theme);
  expect(piSettings.userOnly).toEqual(USER_PI_SETTINGS.userOnly);
  expect(piSettings.extensions.filter((entry: string) => entry === '@other/extension')).toHaveLength(1);
  const piMcp = readJson(f.paths.piMcp);
  expect(piMcp.mcpServers.other).toEqual(USER_PI_MCP.mcpServers.other);
  expect(piMcp.custom).toEqual(USER_PI_MCP.custom);

  const hermes = readJson(f.paths.hermesSidecar);
  expect(hermes.cli).toBe(USER_HERMES_SIDECAR.cli);
  expect(hermes.timeout_s).toBe(USER_HERMES_SIDECAR.timeout_s);
  expect(hermes.custom_note).toBe(USER_HERMES_SIDECAR.custom_note);
  expect(hermes.nested).toEqual(USER_HERMES_SIDECAR.nested);
  expect(readFileSync(f.paths.hermesUserNotes, 'utf8')).toBe(f.originals.get(f.paths.hermesUserNotes) as string);
}

function assertOtherHostsUntouched(f: Fixture, harness: SupportedHarness): void {
  for (const [path, owner] of f.ownerByPath) {
    if (owner === harness) continue;
    expect(readFileSync(path, 'utf8')).toBe(f.originals.get(path) as string);
  }
}

function assertNoCortexEntries(f: Fixture): void {
  const claudeSettings = readJson(f.paths.claudeSettings);
  const hooks = claudeSettings.hooks as Record<string, any[]>;
  for (const groups of Object.values(hooks)) {
    for (const group of groups) {
      expect(group?.managedBy).not.toBe(CORTEX_MANAGED_MARKER);
      const serialized = JSON.stringify(group);
      expect(serialized).not.toContain('cortex recall');
      expect(serialized).not.toContain('cortex record');
    }
  }
  expect(Object.keys(hooks).sort()).toEqual(['Notification', 'SessionStart', 'Stop']);
  const claudeMcp = readJson(f.paths.claudeMcp);
  expect(claudeMcp.mcpServers.cortex).toBeUndefined();
  expect(claudeMcp.mcpServers['cortex-local']).toBeUndefined();
  expect(Object.keys(claudeMcp.mcpServers).sort()).toEqual(['docs', 'github']);

  const opencode = readJson(f.paths.opencodeProject);
  expect(opencode.mcp.servers.cortex).toBeUndefined();
  expect(opencode.mcp.servers['cortex-local']).toBeUndefined();
  expect(Object.keys(opencode.mcp.servers)).toEqual(['github']);
  expect(opencode.plugins).toEqual(USER_OPENCODE_PROJECT.plugins);
  expect(opencode.plugin).toBeUndefined();

  const openclaw = readJson(f.paths.openclaw);
  expect(openclaw.mcp.servers.cortex).toBeUndefined();
  expect(openclaw.mcp.servers['cortex-local']).toBeUndefined();
  expect(Object.keys(openclaw.mcp.servers)).toEqual(['other']);
  expect(openclaw.skills.entries.cortex).toBeUndefined();
  expect(Object.keys(openclaw.skills.entries)).toEqual(['other']);

  const piSettings = readJson(f.paths.piSettings);
  expect(piSettings.extensions.filter((entry: string) => entry === CORTEX_PI_EXTENSION)).toHaveLength(0);
  expect(readFileSync(f.paths.piSettings, 'utf8')).not.toContain(`${DQ}${CORTEX_PI_EXTENSION}${DQ}`);
  const piMcp = readJson(f.paths.piMcp);
  expect(piMcp.mcpServers.cortex).toBeUndefined();
  expect(piMcp.mcpServers['cortex-local']).toBeUndefined();
  expect(Object.keys(piMcp.mcpServers)).toEqual(['other']);
  expect(existsSync(f.paths.piContinuity)).toBe(false);

  const hermes = readJson(f.paths.hermesSidecar);
  expect(hermes.url).toBeUndefined();
  expect(hermes.scope).toBeUndefined();
  expect(hermes.continuity_enabled).toBeUndefined();
  expect(hermes.continuity_task_key).toBeUndefined();
  expect(hermes.continuity_recipient).toBeUndefined();
  expect(hermes.continuity_cursor_path).toBeUndefined();
  expect(existsSync(f.paths.hermesStatus)).toBe(false);
  for (const file of HERMES_PROVIDER_FILES) {
    expect(existsSync(join(f.paths.hermesPluginDir, file))).toBe(false);
  }
  expect(existsSync(f.paths.hermesUserNotes)).toBe(true);
}

function assertOriginalBytesRestored(f: Fixture): void {
  for (const [path, original] of f.originals) {
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe(original);
  }
}

describe('p114-23 multi-host install idempotency positive', () => {
  for (const harness of SUPPORTED_HARNESSES) {
    test(`single host ${harness}: install, byte-idempotent second install, exact uninstall`, () => {
      const f = createFixture();
      const options = fixtureOptions(f);

      const firstReports = installHarness(harness, options);
      expect(firstReports).toHaveLength(1);
      const first = reportFor(firstReports, harness);
      assertFirstInstallPlan(harness, first, f);
      assertHostWired(f, harness);
      assertNoDuplicateCortexEntriesFor(harness, f);
      assertUserDataIntact(f);
      assertOtherHostsUntouched(f, harness);

      const afterFirst = captureTree(f.home, f.project);
      const secondReports = installHarness(harness, options);
      expect(secondReports).toHaveLength(1);
      const second = reportFor(secondReports, harness);
      expect(second.detected).toBe(true);
      expect(second.files.length).toBeGreaterThan(0);
      expect(second.files.every((file) => file.action === 'unchanged')).toBe(true);
      expect(second.files.every((file) => file.backupPath === undefined)).toBe(true);
      expect(captureTree(f.home, f.project)).toEqual(afterFirst);
      assertNoDuplicateCortexEntriesFor(harness, f);

      const uninstallReports = uninstallHarness(harness, options);
      expect(uninstallReports).toHaveLength(1);
      const uninstalled = reportFor(uninstallReports, harness);
      expect(uninstalled.detected).toBe(true);
      expect(uninstalled.installed).toBe(true);
      assertUserDataIntact(f);
      assertNoCortexEntries(f);
      assertOriginalBytesRestored(f);
    });
  }

  test('combined all target: all five hosts install, second run is byte-identical, uninstall restores user-only config', () => {
    const f = createFixture();
    const options = fixtureOptions(f);

    const firstReports = installHarness('all', options);
    expect(firstReports).toHaveLength(SUPPORTED_HARNESSES.length);
    expect(firstReports.map((report) => report.harness)).toEqual([...SUPPORTED_HARNESSES]);
    for (const harness of SUPPORTED_HARNESSES) {
      const report = reportFor(firstReports, harness);
      assertFirstInstallPlan(harness, report, f);
      assertHostWired(f, harness);
      assertNoDuplicateCortexEntriesFor(harness, f);
    }
    assertUserDataIntact(f);

    const afterFirst = captureTree(f.home, f.project);
    const secondReports = installHarness('all', options);
    expect(secondReports).toHaveLength(SUPPORTED_HARNESSES.length);
    expect(secondReports.map((report) => report.harness)).toEqual([...SUPPORTED_HARNESSES]);
    for (const harness of SUPPORTED_HARNESSES) {
      const report = reportFor(secondReports, harness);
      expect(report.detected).toBe(true);
      expect(report.files.length).toBeGreaterThan(0);
      expect(report.files.every((file) => file.action === 'unchanged')).toBe(true);
      expect(report.files.every((file) => file.backupPath === undefined)).toBe(true);
      assertNoDuplicateCortexEntriesFor(harness, f);
    }
    expect(captureTree(f.home, f.project)).toEqual(afterFirst);
    assertUserDataIntact(f);

    const uninstallReports = uninstallHarness('all', options);
    expect(uninstallReports).toHaveLength(SUPPORTED_HARNESSES.length);
    expect(uninstallReports.map((report) => report.harness)).toEqual([...SUPPORTED_HARNESSES]);
    for (const harness of SUPPORTED_HARNESSES) {
      const report = reportFor(uninstallReports, harness);
      expect(report.detected).toBe(true);
      expect(report.installed).toBe(true);
    }
    assertUserDataIntact(f);
    assertNoCortexEntries(f);
    assertOriginalBytesRestored(f);
  });
});
