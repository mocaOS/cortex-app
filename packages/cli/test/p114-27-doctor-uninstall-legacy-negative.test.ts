/**
 * Wave 114 lane 3 (p114-27) — independent negative Bun test for legacy
 * uninstall & doctor UX.
 *
 * Counterexamples:
 *   1. Corrupt/malformed JSON host config (.claude/settings.json) -> doctor
 *      reports a parse/corrupt finding; uninstall fails closed and preserves
 *      the file bytes (never overwrites/truncates).
 *   2. Corrupt/malformed TOML host config (~/.codex/config.toml) -> doctor
 *      reports a parse/corrupt finding; uninstall fails closed and preserves
 *      the file bytes.
 *   3. Legacy pre-manifest hooks/MCP entries pointing at missing binaries ->
 *      doctor flags a required failure (never healthy); uninstall --preview
 *      surfaces the legacy artifacts and writes nothing.
 *
 * Matched clean recovery controls prove each parser/validator accepts healthy
 * state: valid JSON/TOML user configs are healthy and preserved, and making
 * the legacy binary paths executable clears the broken-binary failure.
 *
 * No module mocking and no type-check suppression.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runCortexDoctor } from '../src/p64-doctor.ts';
import { runCli } from '../src/index.ts';

type UnknownRecord = Record<string, unknown>;
const NL = String.fromCharCode(10);
const CORRUPT_RX = /(corrupt|malformed|invalid|parse|syntax|broken|unreadable)/iu;
const BROKEN_BINARY_RX = /(binary|executable|ENOENT|ENOEXEC|stale|broken|old[-_ ]?(cli|binary|path)|missing[-_ ]?(binary|command|path|executable)|not[-_ ]?executable|command[-_ ]?(missing|path|not[-_ ]?found))/iu;

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn !== undefined) fn();
  }
});

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface Fixture {
  root: string;
  home: string;
  project: string;
  dbPath: string;
  env: Record<string, string>;
}

async function createFixture(prefix: string): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const project = join(root, 'project');
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  const env: Record<string, string> = {
    HOME: home,
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    TMPDIR: tmpdir(),
    LANG: 'C.UTF-8',
    TZ: 'UTC',
    NO_COLOR: '1',
  };
  const init = await runCli(['init', '--json'], { env });
  if (init.exitCode !== 0) {
    throw new Error('init failed: ' + init.stderr.slice(-800));
  }
  const dbPath = join(home, '.cortex', 'cortex.db');
  if (!existsSync(dbPath)) throw new Error('init did not create ' + dbPath);
  return { root, home, project, dbPath, env };
}

function writeText(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, 'utf8');
}

function writeJson(path: string, value: unknown): void {
  writeText(path, JSON.stringify(value, null, 2) + NL);
}

function writeExecutable(path: string): void {
  writeText(path, '#!/bin/sh' + NL + 'exit 0' + NL);
  chmodSync(path, 0o755);
}

function lastJsonObject(result: { stdout: string; stderr: string; exitCode: number }): UnknownRecord {
  const lines = result.stdout
    .split(NL)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('{'));
  const line = lines[lines.length - 1] ?? '';
  if (line.length === 0) {
    return { rawStdout: result.stdout.slice(-2000), rawStderr: result.stderr.slice(-2000) };
  }
  try {
    const parsed: unknown = JSON.parse(line);
    return isRecord(parsed) ? parsed : { value: parsed };
  } catch {
    return { rawStdout: result.stdout.slice(-2000), rawStderr: result.stderr.slice(-2000) };
  }
}

function findingMentions(value: unknown, path: string, pattern: RegExp): boolean {
  const visit = (node: unknown): boolean => {
    if (typeof node === 'string') return node.includes(path) && pattern.test(node);
    if (Array.isArray(node)) return node.some(visit);
    if (!isRecord(node)) return false;
    const direct = Object.entries(node)
      .filter(
        ([, entry]) =>
          typeof entry === 'string' || typeof entry === 'number' || typeof entry === 'boolean',
      )
      .map(([key, entry]) => key + ':' + String(entry))
      .join(' ');
    if (direct.includes(path) && pattern.test(direct)) return true;
    return Object.values(node).some(visit);
  };
  return visit(value);
}

function responseMentions(
  result: { stdout: string; stderr: string; exitCode: number },
  path: string,
  pattern: RegExp,
): boolean {
  return (
    findingMentions(result.stdout, path, pattern) ||
    findingMentions(result.stderr, path, pattern) ||
    findingMentions(lastJsonObject(result), path, pattern)
  );
}

async function doctorReport(fixture: Fixture) {
  return runCortexDoctor({
    dbPath: fixture.dbPath,
    homeDir: fixture.home,
    cwd: fixture.project,
    platform: 'linux',
    env: fixture.env,
  });
}

describe('p114-27 corrupt/malformed host config JSON', () => {
  test('malformed .claude/settings.json fails doctor with parse/corrupt finding and fail-closed uninstall preserves bytes', async () => {
    const f = await createFixture('p114-27-a-');
    const settingsPath = join(f.project, '.claude', 'settings.json');
    const corrupt =
      '{' +
      NL +
      '  "hooks": {' +
      NL +
      '    "SessionStart": [' +
      NL +
      '      { "hooks": [ { "type": "command", "command": "cortex recall --json --query project standing brief --scope private", "timeout": 15 } ] }' +
      NL;
    writeText(settingsPath, corrupt);

    const report = await doctorReport(f);
    expect(report.ok).toBe(false);
    expect(report.exitCode).toBe(1);
    expect(findingMentions(report, settingsPath, CORRUPT_RX)).toBe(true);

    const before = readFileSync(settingsPath);
    const uninstall = await runCli(
      ['uninstall', '--home', f.home, '--project', f.project, '--json'],
      { env: f.env },
    );
    expect(uninstall.exitCode).not.toBe(0);
    expect(responseMentions(uninstall, settingsPath, CORRUPT_RX)).toBe(true);
    const after = readFileSync(settingsPath);
    expect(after.equals(before)).toBe(true);
    expect(after.length).toBeGreaterThan(0);
    expect(existsSync(join(f.project, '.cortex', 'setup-manifest.json'))).toBe(false);
  });

  test('clean JSON host config control: doctor healthy and uninstall preserves bytes', async () => {
    const f = await createFixture('p114-27-b-');
    const settingsPath = join(f.project, '.claude', 'settings.json');
    writeText(
      settingsPath,
      JSON.stringify(
        {
          theme: 'solarized',
          hooks: {
            Notification: [
              { hooks: [{ type: 'command', command: 'echo user-notify', timeout: 5 }] },
            ],
          },
        },
        null,
        2,
      ) + NL,
    );

    const report = await doctorReport(f);
    expect(report.ok).toBe(true);
    expect(report.exitCode).toBe(0);
    expect(findingMentions(report, settingsPath, CORRUPT_RX)).toBe(false);

    const before = readFileSync(settingsPath);
    const uninstall = await runCli(
      ['uninstall', '--home', f.home, '--project', f.project, '--json'],
      { env: f.env },
    );
    expect(uninstall.exitCode).toBe(0);
    expect(readFileSync(settingsPath).equals(before)).toBe(true);
  });
});

describe('p114-27 corrupt/malformed host config TOML', () => {
  test('malformed ~/.codex/config.toml fails doctor with parse/corrupt finding and fail-closed uninstall preserves bytes', async () => {
    const f = await createFixture('p114-27-c-');
    const configTomlPath = join(f.home, '.codex', 'config.toml');
    const corruptToml =
      `[mcp_servers.cortex${NL}` +
      `command = 'npx'${NL}` +
      `args = ['-y', '@mocaos/cortex-mcp', '--transport', 'stdio', '--db', '${f.dbPath}'${NL}`;
    writeText(configTomlPath, corruptToml);

    const report = await doctorReport(f);
    expect(report.ok).toBe(false);
    expect(report.exitCode).toBe(1);
    expect(findingMentions(report, configTomlPath, CORRUPT_RX)).toBe(true);

    const before = readFileSync(configTomlPath);
    const uninstall = await runCli(
      ['uninstall', '--home', f.home, '--project', f.project, '--json'],
      { env: f.env },
    );
    expect(uninstall.exitCode).not.toBe(0);
    expect(responseMentions(uninstall, configTomlPath, CORRUPT_RX)).toBe(true);
    const after = readFileSync(configTomlPath);
    expect(after.equals(before)).toBe(true);
    expect(after.length).toBeGreaterThan(0);
    expect(existsSync(join(f.project, '.cortex', 'setup-manifest.json'))).toBe(false);
  });

  test('clean TOML host config control: doctor healthy and uninstall preserves bytes', async () => {
    const f = await createFixture('p114-27-d-');
    const configTomlPath = join(f.home, '.codex', 'config.toml');
    const cleanToml =
      `model = 'gpt-5'${NL}` +
      `[mcp_servers.other]${NL}` +
      `command = 'npx'${NL}` +
      `args = ['-y', 'other-mcp']${NL}`;
    writeText(configTomlPath, cleanToml);

    const report = await doctorReport(f);
    expect(report.ok).toBe(true);
    expect(report.exitCode).toBe(0);
    expect(findingMentions(report, configTomlPath, CORRUPT_RX)).toBe(false);

    const before = readFileSync(configTomlPath);
    const uninstall = await runCli(
      ['uninstall', '--home', f.home, '--project', f.project, '--json'],
      { env: f.env },
    );
    expect(uninstall.exitCode).toBe(0);
    expect(readFileSync(configTomlPath).equals(before)).toBe(true);
  });
});

describe('p114-27 legacy broken binary path', () => {
  test('legacy hooks/MCP pointing at missing binaries are required failures; executable recovery is healthy', async () => {
    const broken = await createFixture('p114-27-e-');
    const hookBin = join(broken.root, 'old-bin', 'cortex');
    const mcpBin = join(broken.root, 'old-bin', 'cortex-mcp');
    const settingsPath = join(broken.project, '.claude', 'settings.json');
    const mcpPath = join(broken.project, '.mcp.json');
    const legacySettings = {
      hooks: {
        SessionStart: [
          {
            matcher: 'startup|resume|clear|compact',
            hooks: [
              {
                type: 'command',
                command: `${hookBin} recall --json --query 'project standing brief' --scope private --k 5 --max-tokens 1200`,
                timeout: 15,
              },
            ],
          },
        ],
      },
    };
    const legacyMcp = {
      mcpServers: {
        'cortex-local': {
          command: mcpBin,
          args: ['-y', '@mocaos/cortex-mcp', '--transport', 'stdio', '--db', broken.dbPath],
          env: { CORTEX_DB: broken.dbPath, CORTEX_SCOPE: 'scope:private' },
        },
      },
    };
    writeJson(settingsPath, legacySettings);
    writeJson(mcpPath, legacyMcp);

    const brokenReport = await doctorReport(broken);
    expect(brokenReport.ok).toBe(false);
    expect(brokenReport.exitCode).toBe(1);
    const flaggedSettings = findingMentions(brokenReport, settingsPath, BROKEN_BINARY_RX);
    const flaggedMcp = findingMentions(brokenReport, mcpPath, BROKEN_BINARY_RX);
    expect(flaggedSettings || flaggedMcp).toBe(true);

    const settingsBefore = readFileSync(settingsPath);
    const mcpBefore = readFileSync(mcpPath);
    const preview = await runCli(
      ['uninstall', '--preview', '--home', broken.home, '--project', broken.project, '--json'],
      { env: broken.env },
    );
    const previewText = JSON.stringify(lastJsonObject(preview));
    expect(
      previewText.includes(settingsPath) ||
        previewText.includes(mcpPath) ||
        previewText.includes('.claude/settings.json') ||
        previewText.includes('.mcp.json'),
    ).toBe(true);
    expect(readFileSync(settingsPath).equals(settingsBefore)).toBe(true);
    expect(readFileSync(mcpPath).equals(mcpBefore)).toBe(true);

    const recovered = await createFixture('p114-27-f-');
    const recoveredHookBin = join(recovered.root, 'old-bin', 'cortex');
    const recoveredMcpBin = join(recovered.root, 'old-bin', 'cortex-mcp');
    writeExecutable(recoveredHookBin);
    writeExecutable(recoveredMcpBin);
    const recoveredSettingsPath = join(recovered.project, '.claude', 'settings.json');
    const recoveredMcpPath = join(recovered.project, '.mcp.json');
    writeJson(recoveredSettingsPath, {
      hooks: {
        SessionStart: [
          {
            matcher: 'startup|resume|clear|compact',
            hooks: [
              {
                type: 'command',
                command: `${recoveredHookBin} recall --json --query 'project standing brief' --scope private --k 5 --max-tokens 1200`,
                timeout: 15,
              },
            ],
          },
        ],
      },
    });
    writeJson(recoveredMcpPath, {
      mcpServers: {
        'cortex-local': {
          command: recoveredMcpBin,
          args: ['-y', '@mocaos/cortex-mcp', '--transport', 'stdio', '--db', recovered.dbPath],
          env: { CORTEX_DB: recovered.dbPath, CORTEX_SCOPE: 'scope:private' },
        },
      },
    });

    const recoveredReport = await doctorReport(recovered);
    expect(recoveredReport.ok).toBe(true);
    expect(recoveredReport.exitCode).toBe(0);
    expect(findingMentions(recoveredReport, recoveredSettingsPath, BROKEN_BINARY_RX)).toBe(false);
    expect(findingMentions(recoveredReport, recoveredMcpPath, BROKEN_BINARY_RX)).toBe(false);
  });
});
