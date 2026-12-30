/**
 * Wave 114 p114-31 - multi-host install malformed-config negative controls.
 *
 * Independent Bun suite for every host installer discovered under
 * packages/cli/src/host-install/ (falling back to the inline installer.ts
 * harness dispatch when the modular directory has not been created yet).
 * Each counterexample seeds a malformed config file for every config target
 * of every host, invokes install and uninstall, and asserts fail-closed refusal
 * plus byte-identical preservation of the original corrupt user file with zero
 * backups, temp files, or sibling writes. The matched recovery control seeds
 * valid user config for every host, installs twice, uninstalls twice, and
 * asserts idempotent byte behaviour plus preservation of user content.
 *
 * No module mocking and no TypeScript suppression.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  SUPPORTED_HARNESSES,
  installHarness,
  uninstallHarness,
  type HarnessInstallOptions,
} from '../src/installer.ts';

const NL = String.fromCharCode(10);
const DQ = String.fromCharCode(34);
const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const HOST_INSTALL_DIR = join(TEST_DIR, '..', 'src', 'host-install');
const TMP_BASE = existsSync('/tmp/opencode') ? '/tmp/opencode' : tmpdir();
const TEST_TIMEOUT_MS = 120000;
const EXPECTED_JSON_HOSTS = ['claude-code', 'opencode', 'openclaw', 'pi', 'hermes'];
const USER_KEY = 'p114_31_user';
const USER_VALUE = { keep: true };
const TRUNCATED_JSON = '{' + DQ + 'p114_31_user' + DQ + ': {' + DQ + 'keep' + DQ + ': true';
const NON_OBJECT_JSON = ['[1, 2, 3]' + NL, 'null' + NL, DQ + 'p114-31' + DQ + NL, '42' + NL];
const INVALID_TOML = [
  'model = ' + DQ + 'unterminated' + NL,
  'model = ' + DQ + 'a' + DQ + NL + 'model = ' + DQ + 'b' + DQ + NL,
  '[mcp_servers.cortex' + NL + 'command = ' + DQ + 'x' + DQ + NL,
];
const VALID_TOML = [
  '# p114-31 user comment',
  'model = ' + DQ + 'keep-me' + DQ,
  '',
  '[mcp_servers.user]',
  'command = ' + DQ + 'echo' + DQ,
  'args = [' + DQ + 'hello' + DQ + ']',
  '',
].join(NL);

type TargetFormat = 'json' | 'toml';
type Operation = 'install' | 'uninstall';

interface TargetSpec {
  host: string;
  relPath: string;
  format: TargetFormat;
}

interface Fixture {
  root: string;
  home: string;
  project: string;
  hermesHome: string;
}

interface AdapterLike {
  harness: string;
  prepareInstall: unknown;
  prepareUninstall: unknown;
}

interface Discovery {
  mode: 'host-install' | 'inline-installer';
  hosts: string[];
  adapterFiles: Map<string, string>;
  targetsByHost: Map<string, TargetSpec[]>;
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup !== undefined) cleanup();
  }
});

function makeFixture(): Fixture {
  const root = mkdtempSync(join(TMP_BASE, 'p114-31-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const project = join(root, 'project');
  const hermesHome = join(home, '.hermes');
  for (const dir of [
    home,
    project,
    hermesHome,
    join(home, '.claude'),
    join(home, '.openclaw'),
    join(home, '.pi'),
    join(home, '.codex'),
    join(home, '.config', 'opencode'),
    join(project, '.pi'),
    join(project, '.opencode'),
    join(project, '.claude'),
  ]) {
    mkdirSync(dir, { recursive: true });
  }
  return { root, home, project, hermesHome };
}

function optionsFor(fx: Fixture): HarnessInstallOptions {
  return {
    homeDir: fx.home,
    projectDir: fx.project,
    hermesHome: fx.hermesHome,
    continuity: true,
  };
}

function callInstall(host: string, options: HarnessInstallOptions): unknown {
  const fn = installHarness as unknown as (
    harness: string,
    opts: HarnessInstallOptions,
  ) => unknown;
  return fn(host, options);
}

function callUninstall(host: string, options: HarnessInstallOptions): unknown {
  const fn = uninstallHarness as unknown as (
    harness: string,
    opts: HarnessInstallOptions,
  ) => unknown;
  return fn(host, options);
}

function snapshotTree(root: string): Record<string, string> {
  const entries: Record<string, string> = {};
  const walk = (dir: string): void => {
    const children = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of children) {
      const full = join(dir, entry.name);
      const rel = relative(root, full).split(sep).join('/');
      if (entry.isDirectory()) {
        entries['d:' + rel] = '';
        walk(full);
      } else if (entry.isSymbolicLink()) {
        entries['l:' + rel] = readlinkSync(full);
      } else {
        entries['f:' + rel] = readFileSync(full).toString('base64');
      }
    }
  };
  walk(root);
  return entries;
}

function assertNoArtifacts(snapshot: Record<string, string>): void {
  for (const key of Object.keys(snapshot)) {
    expect(key.includes('.cortex.bak')).toBe(false);
    expect(key.includes('.cortex-tmp-')).toBe(false);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function collectAdapters(value: unknown, out: AdapterLike[], seen: Set<unknown>): void {
  if (Array.isArray(value)) {
    if (seen.has(value)) return;
    seen.add(value);
    for (const item of value) collectAdapters(item, out, seen);
    return;
  }
  if (!isRecord(value)) return;
  if (seen.has(value)) return;
  seen.add(value);
  const harness = value.harness;
  if (
    typeof harness === 'string' &&
    typeof value.prepareInstall === 'function' &&
    typeof value.prepareUninstall === 'function'
  ) {
    out.push({
      harness,
      prepareInstall: value.prepareInstall,
      prepareUninstall: value.prepareUninstall,
    });
    return;
  }
  for (const child of Object.values(value)) collectAdapters(child, out, seen);
}

async function scanAdapters(): Promise<Map<string, string>> {
  const adapters = new Map<string, string>();
  if (!existsSync(HOST_INSTALL_DIR)) return adapters;
  const allFiles = readdirSync(HOST_INSTALL_DIR)
    .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
    .sort();
  const ordered = [
    ...allFiles.filter((name) => name !== 'index.ts'),
    ...allFiles.filter((name) => name === 'index.ts'),
  ];
  for (const file of ordered) {
    const mod = (await import(pathToFileURL(join(HOST_INSTALL_DIR, file)).href)) as Record<
      string,
      unknown
    >;
    const found: AdapterLike[] = [];
    collectAdapters(mod, found, new Set<unknown>());
    for (const adapter of found) {
      if (!adapters.has(adapter.harness)) adapters.set(adapter.harness, file);
    }
  }
  return adapters;
}

async function discoverTargetsForHost(host: string): Promise<TargetSpec[]> {
  const fx = makeFixture();
  const before = snapshotTree(fx.root);
  let installError: unknown;
  try {
    callInstall(host, optionsFor(fx));
  } catch (error) {
    installError = error;
  }
  if (installError !== undefined) {
    throw new Error('clean install for ' + host + ' failed: ' + String(installError));
  }
  const after = snapshotTree(fx.root);
  const targets: TargetSpec[] = [];
  for (const key of Object.keys(after)) {
    if (!key.startsWith('f:')) continue;
    if (before[key] === after[key]) continue;
    const relPath = key.slice(2);
    const lower = relPath.toLowerCase();
    if (lower.includes('/plugins/cortex/') && lower.endsWith('/status.json')) continue;
    if (lower.endsWith('.json') || lower.endsWith('.jsonc')) {
      targets.push({ host, relPath, format: 'json' });
    } else if (lower.endsWith('.toml')) {
      targets.push({ host, relPath, format: 'toml' });
    }
  }
  if (targets.length === 0) {
    throw new Error('clean install for ' + host + ' wrote no JSON or TOML config target');
  }
  targets.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return targets;
}

let discoveryPromise: Promise<Discovery> | undefined;

async function buildDiscovery(): Promise<Discovery> {
  const adapterFiles = await scanAdapters();
  let mode: Discovery['mode'];
  let hosts: string[];
  if (adapterFiles.size > 0) {
    mode = 'host-install';
    hosts = [...adapterFiles.keys()].sort();
    for (const supported of SUPPORTED_HARNESSES as readonly string[]) {
      expect(hosts).toContain(supported);
    }
  } else {
    mode = 'inline-installer';
    hosts = [...(SUPPORTED_HARNESSES as readonly string[])].sort();
  }
  for (const expected of EXPECTED_JSON_HOSTS) expect(hosts).toContain(expected);
  const targetsByHost = new Map<string, TargetSpec[]>();
  for (const host of hosts) {
    targetsByHost.set(host, await discoverTargetsForHost(host));
  }
  return { mode, hosts, adapterFiles, targetsByHost };
}

async function getDiscovery(): Promise<Discovery> {
  if (discoveryPromise === undefined) discoveryPromise = buildDiscovery();
  return discoveryPromise;
}

function allTargets(discovery: Discovery): TargetSpec[] {
  const out: TargetSpec[] = [];
  for (const host of discovery.hosts) {
    for (const target of discovery.targetsByHost.get(host) ?? []) out.push(target);
  }
  return out;
}

function validJsonFor(host: string, target: TargetSpec): string {
  const base: Record<string, unknown> = {};
  if (host === 'opencode' || target.relPath.endsWith('opencode.json')) {
    base['$schema'] = 'https://opencode.ai/config.json';
    base[USER_KEY] = USER_VALUE;
    base['skills'] = ['.opencode/skills'];
  } else {
    base[USER_KEY] = USER_VALUE;
  }
  return JSON.stringify(base, null, 2) + NL;
}

function validTextFor(host: string, target: TargetSpec): string {
  return target.format === 'toml' ? VALID_TOML : validJsonFor(host, target);
}

async function assertFailClosed(
  host: string,
  target: TargetSpec,
  payload: string,
  operation: Operation,
): Promise<void> {
  const fx = makeFixture();
  const targetAbs = join(fx.root, target.relPath);
  mkdirSync(dirname(targetAbs), { recursive: true });
  const original = Buffer.from(payload, 'utf8');
  writeFileSync(targetAbs, original);
  const before = snapshotTree(fx.root);
  let caught: unknown;
  try {
    const options = optionsFor(fx);
    if (operation === 'install') callInstall(host, options);
    else callUninstall(host, options);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Error);
  const error = caught as Error;
  expect(error.message.length).toBeGreaterThan(0);
  expect(error.message).toContain(targetAbs);
  const afterBytes = readFileSync(targetAbs);
  expect(afterBytes.equals(original)).toBe(true);
  expect(afterBytes.toString('utf8')).toBe(payload);
  const after = snapshotTree(fx.root);
  expect(after).toEqual(before);
  assertNoArtifacts(after);
}

async function assertMultiFileFailClosed(
  host: string,
  targets: TargetSpec[],
  corruptTarget: TargetSpec,
  payload: string,
  operation: Operation,
): Promise<void> {
  const fx = makeFixture();
  const expected = new Map<string, Buffer>();
  for (const target of targets) {
    const abs = join(fx.root, target.relPath);
    mkdirSync(dirname(abs), { recursive: true });
    const text =
      target.relPath === corruptTarget.relPath ? payload : validTextFor(host, target);
    const bytes = Buffer.from(text, 'utf8');
    writeFileSync(abs, bytes);
    expected.set(target.relPath, bytes);
  }
  const before = snapshotTree(fx.root);
  let caught: unknown;
  try {
    const options = optionsFor(fx);
    if (operation === 'install') callInstall(host, options);
    else callUninstall(host, options);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Error);
  const error = caught as Error;
  const corruptAbs = join(fx.root, corruptTarget.relPath);
  expect(error.message).toContain(corruptAbs);
  for (const target of targets) {
    const abs = join(fx.root, target.relPath);
    const original = expected.get(target.relPath);
    expect(original).toBeDefined();
    if (original === undefined) continue;
    const afterBytes = readFileSync(abs);
    expect(afterBytes.equals(original)).toBe(true);
    if (target.relPath === corruptTarget.relPath) {
      expect(afterBytes.toString('utf8')).toBe(payload);
    }
  }
  const after = snapshotTree(fx.root);
  expect(after).toEqual(before);
  assertNoArtifacts(after);
}

describe('p114-31 multi-host install malformed-config negative controls', () => {
  test(
    'matched valid-config recovery: every host installs, stays idempotent, preserves user keys and recovers cleanly',
    async () => {
      const discovery = await getDiscovery();
      expect(discovery.hosts.length).toBeGreaterThanOrEqual(EXPECTED_JSON_HOSTS.length);
      for (const host of discovery.hosts) {
        const targets = discovery.targetsByHost.get(host) ?? [];
        expect(targets.length).toBeGreaterThan(0);
        const fx = makeFixture();
        const originals = new Map<string, string>();
        for (const target of targets) {
          const abs = join(fx.root, target.relPath);
          mkdirSync(dirname(abs), { recursive: true });
          const text = validTextFor(host, target);
          writeFileSync(abs, text, 'utf8');
          originals.set(target.relPath, text);
        }
        const options = optionsFor(fx);
        let firstInstallError: unknown;
        try {
          callInstall(host, options);
        } catch (error) {
          firstInstallError = error;
        }
        expect(firstInstallError).toBeUndefined();
        for (const target of targets) {
          const abs = join(fx.root, target.relPath);
          const installed = readFileSync(abs, 'utf8');
          const original = originals.get(target.relPath);
          expect(original).toBeDefined();
          expect(installed).not.toBe(original);
          if (target.format === 'json') {
            const parsed = JSON.parse(installed) as Record<string, unknown>;
            expect(parsed[USER_KEY]).toEqual(USER_VALUE);
          } else {
            expect(installed).toContain('# p114-31 user comment');
            expect(installed).toContain('model = ' + DQ + 'keep-me' + DQ);
            expect(installed).toContain('[mcp_servers.user]');
          }
        }
        const afterFirstInstall = snapshotTree(fx.root);
        let secondInstallError: unknown;
        try {
          callInstall(host, options);
        } catch (error) {
          secondInstallError = error;
        }
        expect(secondInstallError).toBeUndefined();
        expect(snapshotTree(fx.root)).toEqual(afterFirstInstall);
        let firstUninstallError: unknown;
        try {
          callUninstall(host, options);
        } catch (error) {
          firstUninstallError = error;
        }
        expect(firstUninstallError).toBeUndefined();
        for (const target of targets) {
          const abs = join(fx.root, target.relPath);
          expect(existsSync(abs)).toBe(true);
          const recovered = readFileSync(abs, 'utf8');
          const original = originals.get(target.relPath);
          expect(original).toBeDefined();
          if (original === undefined) continue;
          if (target.format === 'json') {
            const parsed = JSON.parse(recovered) as Record<string, unknown>;
            expect(parsed[USER_KEY]).toEqual(USER_VALUE);
            expect(recovered.toLowerCase()).not.toContain('cortex');
          } else {
            expect(recovered).toBe(original);
          }
        }
        const afterFirstUninstall = snapshotTree(fx.root);
        let secondUninstallError: unknown;
        try {
          callUninstall(host, options);
        } catch (error) {
          secondUninstallError = error;
        }
        expect(secondUninstallError).toBeUndefined();
        expect(snapshotTree(fx.root)).toEqual(afterFirstUninstall);
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'counterexample C1: truncated JSON on every JSON host config fails closed with byte-identical preservation',
    async () => {
      const discovery = await getDiscovery();
      const jsonTargets = allTargets(discovery).filter((target) => target.format === 'json');
      expect(jsonTargets.length).toBeGreaterThan(0);
      for (const target of jsonTargets) {
        for (const operation of ['install', 'uninstall'] as const) {
          await assertFailClosed(target.host, target, TRUNCATED_JSON, operation);
        }
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'counterexample C2: non-object top-level JSON on every JSON host config fails closed with byte-identical preservation',
    async () => {
      const discovery = await getDiscovery();
      const jsonTargets = allTargets(discovery).filter((target) => target.format === 'json');
      expect(jsonTargets.length).toBeGreaterThan(0);
      for (const target of jsonTargets) {
        for (const payload of NON_OBJECT_JSON) {
          for (const operation of ['install', 'uninstall'] as const) {
            await assertFailClosed(target.host, target, payload, operation);
          }
        }
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'counterexample C3: invalid TOML on every TOML host config fails closed with byte-identical preservation',
    async () => {
      const discovery = await getDiscovery();
      const tomlTargets = allTargets(discovery).filter((target) => target.format === 'toml');
      expect(tomlTargets.length).toBeGreaterThan(0);
      for (const target of tomlTargets) {
        for (const payload of INVALID_TOML) {
          for (const operation of ['install', 'uninstall'] as const) {
            await assertFailClosed(target.host, target, payload, operation);
          }
        }
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'counterexample C4: multi-file host corruption leaves every sibling config byte-identical and writes nothing',
    async () => {
      const discovery = await getDiscovery();
      let multiFileCases = 0;
      for (const host of discovery.hosts) {
        const targets = discovery.targetsByHost.get(host) ?? [];
        if (targets.length < 2) continue;
        multiFileCases += 1;
        for (const corruptTarget of targets) {
          const payload =
            corruptTarget.format === 'toml'
              ? INVALID_TOML[0] ?? ''
              : TRUNCATED_JSON;
          for (const operation of ['install', 'uninstall'] as const) {
            await assertMultiFileFailClosed(host, targets, corruptTarget, payload, operation);
          }
        }
      }
      expect(multiFileCases).toBeGreaterThan(0);
    },
    TEST_TIMEOUT_MS,
  );
});
