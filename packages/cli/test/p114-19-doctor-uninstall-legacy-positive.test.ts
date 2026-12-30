/**
 * Wave 114 Lane 3 p114-19 independent positive control - legacy host install
 * diagnostics and cleanup UX.
 *
 * Fixture: a disposable HOME with a freshly initialized local store and a
 * disposable project carrying legacy Cortex host install artifacts:
 *   - old-shape Claude hook groups with no cortexManaged/managedBy marker
 *     beside unrelated user hooks;
 *   - a corrupt .cortex/setup-manifest.json ownership manifest;
 *   - stale cortex and cortex-local MCP entries beside an unrelated user MCP
 *     server in .mcp.json plus an unrelated top-level user key.
 *
 * Sequence: cortex doctor must surface a clear legacy diagnostic with
 * cortex uninstall remediation; cortex uninstall must remove every Cortex
 * legacy entry while preserving unrelated user config and clearing the corrupt
 * manifest; a second cortex doctor must be clean.
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const CLI_BIN = resolve(import.meta.dir, '..', 'src', 'bin.ts');
const NL = String.fromCharCode(10);
const DQ = String.fromCharCode(34);

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2), 'utf8');
}

function readJsonObject(path: string): UnknownRecord {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!isRecord(parsed)) throw new Error(`expected a JSON object at ${path}`);
  return parsed;
}

interface Roots {
  home: string;
  project: string;
}

function runCortex(
  argv: string[],
  roots: Roots,
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(
    process.execPath,
    ['--no-env-file', CLI_BIN, ...argv, '--json'],
    {
      cwd: roots.project,
      env: {
        PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
        HOME: roots.home,
        TMPDIR: process.env.TMPDIR ?? tmpdir(),
        NO_COLOR: '1',
        LANG: 'C.UTF-8',
        TZ: 'UTC',
      },
      encoding: 'utf8',
      input: '',
      timeout: 60_000,
    },
  );
  if (result.error) throw result.error;
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

function parseJsonLine(result: {
  status: number;
  stdout: string;
  stderr: string;
}): UnknownRecord {
  const lines = result.stdout
    .trim()
    .split(NL)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const last = lines[lines.length - 1];
  if (last === undefined) {
    throw new Error(
      `no JSON output (exit ${result.status}): ${result.stderr.slice(-1200)}`,
    );
  }
  const parsed: unknown = JSON.parse(last);
  if (!isRecord(parsed)) {
    throw new Error(`expected JSON object output, got ${typeof parsed}`);
  }
  return parsed;
}

function collectAllStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') {
    out.push(value);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectAllStrings(item, out);
    return out;
  }
  if (isRecord(value)) {
    for (const item of Object.values(value)) collectAllStrings(item, out);
  }
  return out;
}

function activeLegacyDiagnostics(report: UnknownRecord): string[] {
  const findings: string[] = [];
  const checks = Array.isArray(report['checks']) ? report['checks'] : [];
  for (const check of checks) {
    if (!isRecord(check)) continue;
    if (!/legacy/i.test(JSON.stringify(check))) continue;
    const status = typeof check['status'] === 'string' ? check['status'] : '';
    if (status === 'pass' && check['ok'] !== false) continue;
    findings.push(JSON.stringify(check));
  }
  const warnings = Array.isArray(report['warnings']) ? report['warnings'] : [];
  for (const warning of warnings) {
    if (!isRecord(warning)) continue;
    if (/legacy/i.test(JSON.stringify(warning))) {
      findings.push(JSON.stringify(warning));
    }
  }
  for (const [key, value] of Object.entries(report)) {
    if (!/legacy/i.test(key)) continue;
    if (value === false || value === null || value === undefined) continue;
    if (isRecord(value)) {
      const cleanFlag = value['clean'] === true || value['ok'] === true;
      const collections = ['artifacts', 'issues', 'findings', 'diagnostics'];
      const hasCollection = collections.some((field) => field in value);
      const allEmpty = collections.every((field) => {
        const collection = value[field];
        return (
          collection === undefined ||
          (Array.isArray(collection) && collection.length === 0)
        );
      });
      if (cleanFlag && (allEmpty || !hasCollection)) continue;
    }
    findings.push(`${key} ${JSON.stringify(value)}`);
  }
  return findings;
}

function hookCommandStrings(settings: UnknownRecord): string[] {
  const hooks = settings['hooks'];
  if (!isRecord(hooks)) return [];
  const commands: string[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!isRecord(value)) return;
    const command = value['command'];
    if (typeof command === 'string') commands.push(command);
    for (const item of Object.values(value)) visit(item);
  };
  visit(hooks);
  return commands;
}

const USER_MCP_SERVER = {
  type: 'stdio',
  command: 'unrelated-user-mcp',
  args: ['serve', '--stdio'],
  env: { USER_TOKEN: '${USER_TOKEN}' },
};
const USER_HOOK_STOP = {
  hooks: [{ type: 'command', command: 'echo user-stop', timeout: 5 }],
};

describe('Wave 114 Lane 3 - legacy doctor diagnostics and uninstall cleanup positive control', () => {
  test('doctor flags legacy host artifacts with remediation, uninstall removes all Cortex legacy entries and preserves user config, second doctor is clean', () => {
    const root = mkdtempSync(join(tmpdir(), 'p114-19-doctor-uninstall-'));
    try {
      const home = join(root, 'home');
      const project = join(root, 'project');
      mkdirSync(home, { recursive: true });
      mkdirSync(project, { recursive: true });
      const roots: Roots = { home, project };

      const init = runCortex(['init'], roots);
      expect(init.status).toBe(0);

      const mcpPath = join(project, '.mcp.json');
      const settingsPath = join(project, '.claude', 'settings.json');
      const manifestPath = join(project, '.cortex', 'setup-manifest.json');

      writeJson(mcpPath, {
        mcpServers: {
          cortex: {
            type: 'http',
            url: 'http://127.0.0.1:8787/mcp',
            headers: { 'X-API-Key': '${CORTEX_API_KEY}' },
            timeout: 600_000,
          },
          'cortex-local': {
            command: 'npx',
            args: [
              '-y',
              '@mocaos/cortex-mcp',
              '--db',
              '/opt/old-cortex-home/cortex.db',
              '--scope',
              'private',
            ],
            env: {
              CORTEX_DB: '/opt/old-cortex-home/cortex.db',
              CORTEX_SCOPE: 'private',
              CORTEX_API_KEY: '${CORTEX_API_KEY}',
            },
          },
          'unrelated-user': USER_MCP_SERVER,
        },
        userTopLevel: { keep: true },
      });

      writeJson(settingsPath, {
        theme: 'dark',
        permissions: { allow: ['Bash(git status)'] },
        hooks: {
          SessionStart: [
            {
              matcher: 'startup',
              hooks: [
                {
                  type: 'command',
                  command: 'echo user-session-start',
                  timeout: 5,
                },
              ],
            },
            {
              matcher: 'startup|resume|clear|compact',
              hooks: [
                {
                  type: 'command',
                  command:
                    'cortex recall --json --query project standing brief --scope private --k 5 --max-tokens 1200',
                  timeout: 20,
                },
              ],
            },
          ],
          UserPromptSubmit: [
            {
              hooks: [
                {
                  type: 'command',
                  command:
                    'sh -c cortex recall --json --query prompt --scope private',
                  timeout: 10,
                },
              ],
            },
          ],
          Stop: [
            USER_HOOK_STOP,
            {
              hooks: [
                {
                  type: 'command',
                  command:
                    'cortex record --source-class session_checkpoint --scope private --json',
                  timeout: 30,
                },
              ],
            },
          ],
        },
      });

      mkdirSync(dirname(manifestPath), { recursive: true });
      writeFileSync(
        manifestPath,
        `{${DQ}schema${DQ}:${DQ}cortex/p96-setup-ownership@1${DQ},${DQ}files${DQ}:[{${DQ}path${DQ}:${DQ}.mcp.json${DQ}}`,
        'utf8',
      );

      const firstDoctor = runCortex(['doctor'], roots);
      const firstReport = parseJsonLine(firstDoctor);
      expect(firstReport['command']).toBe('doctor');
      expect(firstReport['schema']).toBe('cortex/doctor-report@1');

      const firstFindings = activeLegacyDiagnostics(firstReport);
      expect(firstFindings.length).toBeGreaterThan(0);
      const findingBlob = firstFindings.join(NL);
      expect(findingBlob).toMatch(/legacy/i);
      expect(findingBlob).toMatch(/hook|settings[.]json/i);
      expect(findingBlob).toMatch(/manifest|setup-manifest/i);
      expect(findingBlob).toMatch(/mcp|[.]mcp[.]json/i);

      const firstStrings = collectAllStrings(firstReport).join(NL);
      expect(firstStrings).toMatch(/cortex +uninstall/i);
      const firstText = `${firstDoctor.stdout}${firstDoctor.stderr}`;
      expect(firstText).toMatch(/legacy/i);
      expect(firstText).toMatch(/cortex +uninstall/i);

      const uninstall = runCortex(['uninstall'], roots);
      expect(uninstall.status).toBe(0);
      const uninstallReport = parseJsonLine(uninstall);
      expect(uninstallReport['command']).toBe('uninstall');

      expect(existsSync(mcpPath)).toBe(true);
      const finalMcp = readJsonObject(mcpPath);
      const finalServers = isRecord(finalMcp['mcpServers'])
        ? finalMcp['mcpServers']
        : {};
      expect(finalServers['unrelated-user']).toEqual(USER_MCP_SERVER);
      expect(finalServers['cortex']).toBeUndefined();
      expect(finalServers['cortex-local']).toBeUndefined();
      expect(Object.keys(finalServers)).toEqual(['unrelated-user']);
      expect(finalMcp['userTopLevel']).toEqual({ keep: true });

      expect(existsSync(settingsPath)).toBe(true);
      const finalSettings = readJsonObject(settingsPath);
      expect(finalSettings['theme']).toBe('dark');
      expect(finalSettings['permissions']).toEqual({
        allow: ['Bash(git status)'],
      });
      const commands = hookCommandStrings(finalSettings);
      expect(commands).toContain('echo user-session-start');
      expect(commands).toContain('echo user-stop');
      expect(commands.every((command) => !/cortex/i.test(command))).toBe(true);
      const finalHooks = isRecord(finalSettings['hooks'])
        ? finalSettings['hooks']
        : {};
      expect(finalHooks['UserPromptSubmit']).toBeUndefined();
      expect(JSON.stringify(finalSettings)).not.toMatch(/cortex/i);

      expect(existsSync(manifestPath)).toBe(false);

      const secondDoctor = runCortex(['doctor'], roots);
      expect(secondDoctor.status).toBe(0);
      const secondReport = parseJsonLine(secondDoctor);
      expect(secondReport['command']).toBe('doctor');
      expect(secondReport['ok']).toBe(true);
      expect(secondReport['exitCode']).toBe(0);
      expect(activeLegacyDiagnostics(secondReport)).toEqual([]);
      const secondText = `${secondDoctor.stdout}${secondDoctor.stderr}`;
      expect(secondText).toMatch(/doctor: *ok/i);
      expect(secondText).not.toMatch(/cortex +uninstall/i);
      expect(readJsonObject(mcpPath)['mcpServers']).toEqual({
        'unrelated-user': USER_MCP_SERVER,
      });
      expect(hookCommandStrings(readJsonObject(settingsPath))).toContain(
        'echo user-session-start',
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
