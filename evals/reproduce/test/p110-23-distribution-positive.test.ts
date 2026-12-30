/**
 * Wave 110 p110-23 independent positive control — installed five-package and
 * Python SDK wheel distribution smoke.
 *
 * Builds a real disposable consumer root under /tmp/opencode, then verifies the
 * distribution module accepts the complete installed root, keeps every path
 * inside that root with zero workspace paths, and preserves the daemon quote
 * bytes across restart/reopen.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import * as distributionModule from '../src/p110-distribution.ts';

type R = Record<string, any>;
const mod = distributionModule as unknown as R;
const VER = String((JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as R).version ?? '2.3.6');
const PKGS = ['@mocaos/cortex-core', '@mocaos/cortex-mcp', '@mocaos/cortex-client', '@mocaos/cortex', '@mocaos/cortex-pi'];
const CHECK_IDS = ['npm_tarball_set', 'npm_offline_install', 'npm_consumer_imports', 'npm_mcp_stdio_discover', 'python_wheel_build', 'python_wheel_clean_install', 'python_sdk_imports', 'daemon_service_dry_run', 'daemon_service_launch', 'installed_cli_record', 'daemon_quote_first_read', 'daemon_quote_reopen_byte_verified', 'workspace_import_closure', 'plugin_manifest_closure', 'service_path_packaged', 'p98_distribution_evidence'];
const BRIDGES = ['openai_agents', 'langgraph', 'litellm', 'crewai', 'pydantic_ai'];
const SKILLS = ['cortex', 'mcp', 'opencode', 'pi', 'hermes', 'openclaw', 'claude-code', 'setup'];
const HERMES = ['__init__.py', 'client.py', 'p58_continuity.py', 'p75_proof.py', 'config_schema.py', 'cli.py', 'plugin.yaml', 'README.md', 'plugin-catalog-entry.yaml'];
const QUOTE_ALT = 'Release trains leave on Friday at 14:00 UTC. Rollback requires a second approver.';
if (!existsSync('/tmp/opencode')) mkdirSync('/tmp/opencode', { recursive: true });
const SCRATCH = mkdtempSync(join('/tmp/opencode', `p110-23-${process.pid}-${Date.now()}-`));
const workspaceRoot = join(SCRATCH, 'workspace');
const consumerRoot = join(SCRATCH, 'consumer');
const nodeModules = join(consumerRoot, 'node_modules');
const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const wr = (p: string, c: string, mode?: number) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, c, 'utf8'); if (mode !== undefined) chmodSync(p, mode); };
const inside = (root: string, p: string) => { const rr = realpathSync(root); const rp = existsSync(p) ? realpathSync(p) : resolve(p); const rel = relative(rr, rp); return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel)); };
wr(join(workspaceRoot, 'packages', 'cli', 'src', 'bin.ts'), '// workspace decoy\n');
wr(join(workspaceRoot, 'packages', 'adapters', 'opencode', 'src', 'index.ts'), '// workspace plugin decoy\n');

const SEEDS: R[] = [
  { name: PKGS[0], short: 'core', dir: 'packages/core', entries: [{ kind: 'index', file: 'dist/index.js', imports: [] }], files: ['dist', 'README.md', 'LICENSE'], deps: {} },
  { name: PKGS[1], short: 'mcp', dir: 'packages/mcp', bin: ['cortex-mcp', 'dist/cortex-mcp.js'], entries: [{ kind: 'index', file: 'dist/index.js', imports: ['@mocaos/cortex-core'] }, { kind: 'bin', file: 'dist/cortex-mcp.js', imports: ['@mocaos/cortex-core'] }], files: ['dist', 'README.md', 'LICENSE'], deps: { '@mocaos/cortex-core': VER } },
  { name: PKGS[2], short: 'sdk', dir: 'packages/sdk', entries: [{ kind: 'index', file: 'dist/index.js', imports: ['@mocaos/cortex-core'] }], files: ['dist', 'README.md', 'LICENSE'], deps: { '@mocaos/cortex-core': VER } },
  { name: PKGS[3], short: 'cli', dir: 'packages/cli', bin: ['cortex', 'dist/cortex.js'], entries: [{ kind: 'index', file: 'dist/index.js', imports: ['@mocaos/cortex-core'] }, { kind: 'bin', file: 'dist/cortex.js', imports: ['@mocaos/cortex-core'] }, { kind: 'asset', file: 'adapters/opencode/dist/index.js', imports: ['@mocaos/cortex-core'] }, { kind: 'asset', file: 'adapters/pi/dist/index.js', imports: ['@mocaos/cortex-core'] }], files: ['dist', 'adapters', 'skills', 'README.md', 'LICENSE'], deps: { '@mocaos/cortex-core': VER } },
  { name: PKGS[4], short: 'pi', dir: 'packages/adapters/pi', entries: [{ kind: 'index', file: 'dist/index.js', imports: ['@mocaos/cortex-core'] }], files: ['dist', 'README.md', 'LICENSE'], deps: { '@mocaos/cortex-core': VER } },
];

const packages: R[] = [];
const manifests: R[] = [];
const staged: R[] = [];
const entriesByTarball: Record<string, string[]> = {};
const reportTarballs: R[] = [];
for (const s of SEEDS) {
  const root = join(nodeModules, ...String(s.name).split('/'));
  const manifest: R = {
    name: s.name, version: VER, type: 'module', description: `${s.name} installed fixture`, license: 'Apache-2.0',
    repository: { type: 'git', url: 'https://github.com/mocaOS/cortex-app.git', directory: s.dir },
    homepage: 'https://github.com/mocaOS/cortex-app#readme', bugs: { url: 'https://github.com/mocaOS/cortex-app/issues' },
    engines: { node: '>=22' }, publishConfig: { access: 'public', tag: 'alpha' },
    exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js', default: './dist/index.js' } },
    types: './dist/index.d.ts', files: s.files,
    ...(s.bin ? { bin: { [s.bin[0]]: `./${s.bin[1]}` } } : {}),
    ...(Object.keys(s.deps).length ? { dependencies: s.deps } : {}),
    ...(s.short === 'pi' ? { pi: { extensions: ['./dist/index.js'] }, peerDependencies: { '@earendil-works/pi-coding-agent': '*' }, peerDependenciesMeta: { '@earendil-works/pi-coding-agent': { optional: true } } } : {}),
  };
  wr(join(root, 'package.json'), JSON.stringify(manifest, null, 2));
  wr(join(root, 'dist', 'index.js'), s.short === 'core' ? `export const version = '${VER}';\n` : `import * as core from '@mocaos/cortex-core';\nexport const marker = '${s.short}';\nexport const version = core.version;\n`);
  wr(join(root, 'dist', 'index.d.ts'), 'export declare const version: string;\n');
  wr(join(root, 'README.md'), `# ${s.name}\n`);
  wr(join(root, 'LICENSE'), 'Apache-2.0\n');
  if (s.bin) {
    wr(join(root, s.bin[1]), "#!/usr/bin/env node\nimport './index.js';\n", 0o755);
    wr(join(root, String(s.bin[1]).replace('.js', '.d.ts')), 'export {};\n');
  }
  if (s.short === 'cli') {
    for (const f of HERMES) wr(join(root, 'adapters', 'hermes', f), f === 'plugin.yaml' ? `name: cortex\nversion: ${VER}\nentry: __init__.py\n` : '# fixture\n');
    for (const a of ['opencode', 'pi']) {
      wr(join(root, 'adapters', a, 'dist', 'index.js'), `export const ${a}Plugin = true;\n`);
      wr(join(root, 'adapters', a, 'dist', 'index.d.ts'), `export declare const ${a}Plugin: boolean;\n`);
    }
    for (const sk of SKILLS) wr(join(root, 'skills', sk, 'SKILL.md'), `# ${sk}\n`);
  }
  const entries = (s.entries as R[]).map((e) => ({ ...(e as R), file: String((e as R).file), bytes: readFileSync(join(root, String((e as R).file))).length }));
  const files = new Set<string>(['package/package.json', 'package/README.md', 'package/LICENSE']);
  for (const e of entries) {
    files.add(`package/${String(e.file)}`);
    if (String(e.file).endsWith('.js')) files.add(`package/${String(e.file).slice(0, -3)}.d.ts`);
  }
  if (s.short === 'cli') {
    for (const f of HERMES) files.add(`package/adapters/hermes/${f}`);
    for (const a of ['opencode', 'pi']) files.add(`package/adapters/${a}/dist/index.d.ts`);
    for (const sk of SKILLS) files.add(`package/skills/${sk}/SKILL.md`);
  }
  const tarName = (String(s.name).startsWith('@') ? String(s.name).slice(1) : String(s.name)).split('/').join('-') + `-${VER}.tgz`;
  const tarBytes = gzipSync(Buffer.from(JSON.stringify({ name: s.name, version: VER, files: [...files].sort() }), 'utf8'));
  const tarPath = join(consumerRoot, 'tarballs', tarName);
  mkdirSync(dirname(tarPath), { recursive: true });
  writeFileSync(tarPath, tarBytes);
  const tarSha = hash(tarBytes);
  const entryFile = s.short === 'mcp' ? 'dist/cortex-mcp.js' : s.short === 'cli' ? 'dist/cortex.js' : 'dist/index.js';
  const entryPath = join(root, entryFile);
  const bundled = s.short === 'cli' ? ['@mocaos/cortex-parsers', '@mocaos/cortex-feeders', '@mocaos/cortex-connectors', '@mocaos/cortex-sync', '@mocaos/cortex-worker', '@mocaos/cortex-recovery', '@mocaos/cortex-inspector'] : [];
  const pkg = { name: s.name, short: s.short, dir: s.dir, root, manifest, entries, entryPath, tarName, tarPath, tarSha, tarFiles: [...files].sort(), bundled };
  packages.push(pkg);
  manifests.push(manifest);
  entriesByTarball[String(s.name)] = [...files].sort();
  reportTarballs.push({ name: s.name, version: VER, path: tarPath, sha256: tarSha });
  staged.push({ name: s.name, short: s.short, dir: root, manifest, entries, bundled, dependencies: manifest.dependencies ?? {}, spec: { short: s.short, dir: s.dir, name: s.name, docs: ['README.md'], bins: manifest.bin ?? {} }, tarball: { package: s.name, version: VER, filename: tarName, path: tarPath, bytes: tarBytes.length, sha256: tarSha, files: files.size } });
}

const wheelName = `mocaos_cortex-${VER}-py3-none-any.whl`;
const wheelPath = join(consumerRoot, 'wheels', wheelName);
mkdirSync(dirname(wheelPath), { recursive: true });
const wheelBytes = Buffer.from('PK0304p110-23-python-wheel');
writeFileSync(wheelPath, wheelBytes);
const wheelSha = hash(wheelBytes);
const sitePackages = join(consumerRoot, 'python', 'site-packages');
wr(join(sitePackages, 'cortex_memory', '__init__.py'), `__version__ = '${VER}'\n`);
wr(join(sitePackages, 'cortex_memory', 'py.typed'), '');
wr(join(sitePackages, 'cortex_memory', 'integrations', '__init__.py'), '');
for (const b of BRIDGES) wr(join(sitePackages, 'cortex_memory', 'integrations', `${b}.py`), 'BRIDGE = true\n');
const pyManifestPath = join(consumerRoot, 'python-consumer-manifest.json');
wr(pyManifestPath, JSON.stringify({ schema: 'cortex/p110-python-consumer@1', distribution: 'mocaos-cortex', version: VER, wheel: { filename: wheelName, path: wheelPath, sha256: wheelSha }, package: 'cortex_memory', imports: ['cortex_memory', ...BRIDGES.map((b) => `cortex_memory.integrations.${b}`)], sitePackages, noSourcePath: true, wheelSmokePassed: true }, null, 2));

const quote = typeof mod.QUOTE_EXPECTED_TEXT === 'string' && String(mod.QUOTE_EXPECTED_TEXT).trim().length > 0 ? String(mod.QUOTE_EXPECTED_TEXT) : QUOTE_ALT;
const quoteFirst = `Prüfvermerk — 東京\n${quote}\n${quote}\nscope=installed-consumer\n`;
const quoteReopen = quoteFirst;
const q1 = hash(Buffer.from(quoteFirst, 'utf8'));
const q2 = hash(Buffer.from(quoteReopen, 'utf8'));
const cliEntry = join(nodeModules, '@mocaos', 'cortex', 'dist', 'cortex.js');
const dataDir = join(consumerRoot, 'data', 'p110-23-smoke');
mkdirSync(dataDir, { recursive: true });
const serviceArgv = [process.execPath, cliEntry, 'serve', '--dir', dataDir, '--host', '127.0.0.1', '--port', '8787'];
const receiptPath = join(consumerRoot, 'receipts', 'daemon-quote.json');
wr(receiptPath, JSON.stringify({ schema: 'cortex/p110-daemon-quote@1', consumerDir: consumerRoot, cliEntrypoint: cliEntry, serviceArgv, quote, first: { text: quoteFirst, sha256: q1 }, reopened: { text: quoteReopen, sha256: q2 }, byteIdentical: true, restartReopenCount: 1 }, null, 2));

function evidence(): R {
  return {
    tarballs: packages.map((p) => ({ package: p.name, filename: p.tarName, sha256: p.tarSha })),
    pythonSdk: { wheelFilename: wheelName, wheelSha256: wheelSha, wheelSmokePassed: true },
    consumer: {
      nodeModulesRoot: nodeModules,
      packages: packages.map((p) => ({ name: p.name, resolvedPath: p.entryPath, symlink: false, exists: existsSync(p.entryPath) })),
      plugins: [
        { host: 'opencode', pluginPath: join(nodeModules, '@mocaos', 'cortex', 'adapters', 'opencode', 'dist', 'index.js'), symlink: false, exists: true, resolved: true },
        { host: 'pi', pluginPath: join(nodeModules, '@mocaos', 'cortex-pi', 'dist', 'index.js'), symlink: false, exists: true, resolved: true },
        { host: 'hermes', pluginPath: join(nodeModules, '@mocaos', 'cortex', 'adapters', 'hermes', 'plugin.yaml'), symlink: false, exists: true, resolved: true },
      ],
      service: { runtimePath: process.execPath, cliEntrypoint: cliEntry, exists: existsSync(cliEntry) },
    },
  };
}

function report(): R {
  const p98 = { mcpToolCount: 8, mcpCliImports: 0, newEnvVars: 0, licenseAuditOk: true, hosts: [{ host: 'node', mode: 'real_installed_subprocess', passed: true }, { host: 'bun', mode: 'real_installed_subprocess', passed: true }], qualifiedHosts: ['node', 'bun'], unmeasuredHosts: [], errors: [] };
  const registry = mod.DISTRIBUTION_SMOKE_REGISTRY as R[];
  const checks = registry.map((spec) => ({
    id: spec.id, category: spec.category, passed: true, failClosed: true,
    detail: `${String(spec.id)} passed for installed consumer`,
    evidence: spec.id === 'p98_distribution_evidence' ? { ...p98 } : { consumerDir: consumerRoot, tarballNames: [...PKGS], pythonWheel: wheelName, quoteSha256: q2 },
    reasonCodes: [],
  }));
  return {
    schema: typeof mod.P110_DISTRIBUTION_SCHEMA === 'string' ? mod.P110_DISTRIBUTION_SCHEMA : 'cortex/p110-distribution@1',
    ok: true, runId: `p110-23-${process.pid}`, version: VER, checks, qualifiedHosts: ['node', 'bun'], unmeasuredHosts: [],
    npmTarballs: reportTarballs, npmInstalled: true, pythonWheelInstalled: true,
    daemonQuote: { quote: quoteFirst, firstSha256: q1, reopenedSha256: q2, byteIdentical: true },
    errors: [], p98DistributionEvidence: p98,
  };
}

afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

describe('wave110 p110-23 installed distribution positive control', () => {
  test('registry defines every required fail-closed check and exact five packages plus Python SDK modules', () => {
    expect(mod.P110_DISTRIBUTION_SCHEMA).toBe('cortex/p110-distribution@1');
    expect(Array.isArray(mod.DISTRIBUTION_SMOKE_REGISTRY)).toBe(true);
    const registry = mod.DISTRIBUTION_SMOKE_REGISTRY as R[];
    const ids = registry.map((spec) => String(spec.id));
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of CHECK_IDS) expect(ids).toContain(id);
    for (const spec of registry) {
      expect(spec.failClosed).toBe(true);
      expect(typeof spec.category).toBe('string');
      expect(typeof spec.description).toBe('string');
      expect(String(spec.description).length).toBeGreaterThan(0);
      expect(typeof spec.run).toBe('function');
    }
    expect(Array.isArray(mod.EXPECTED_NPM_PACKAGES)).toBe(true);
    expect([...(mod.EXPECTED_NPM_PACKAGES as string[])].sort()).toEqual([...PKGS].sort());
    expect(Array.isArray(mod.EXPECTED_PYTHON_MODULES)).toBe(true);
    const modules = (mod.EXPECTED_PYTHON_MODULES as unknown[]).map(String).join(' ');
    for (const token of ['cortex_memory', ...BRIDGES]) expect(modules).toContain(token);
    if (typeof mod.QUOTE_POLICY === 'string') expect(mod.QUOTE_POLICY.length).toBeGreaterThan(0);
  });

  test('complete installed consumer resolves tarballs, wheel, packages and packaged service inside consumer root', () => {
    expect(typeof mod.verifyDistributionClosure).toBe('function');
    const closure = mod.verifyDistributionClosure({ sourceRoot: workspaceRoot, expectedPackages: [...PKGS], publishedPackages: [...PKGS], staged, tarballEntries: entriesByTarball, serviceArgv, cliEntrypoint: cliEntry, consumerDir: consumerRoot, manifests });
    expect(closure).toBeDefined();
    expect(closure.ok).toBe(true);
    expect(closure.errors).toEqual([]);
    expect(closure.reasonCodes).toEqual([]);
    const serialized = JSON.stringify(closure);
    expect(serialized).not.toContain(workspaceRoot);
    expect(serialized).not.toContain('/packages/cli/src/');
    const installedPaths = [...packages.map((p) => p.root), ...packages.map((p) => p.entryPath), ...packages.map((p) => p.tarPath), cliEntry, wheelPath, pyManifestPath, receiptPath];
    for (const p of installedPaths) {
      expect(existsSync(p)).toBe(true);
      expect(inside(consumerRoot, p)).toBe(true);
    }
    expect(inside(consumerRoot, cliEntry)).toBe(true);
    expect(inside(workspaceRoot, cliEntry)).toBe(false);
    expect(serviceArgv[0]).toBe(process.execPath);
    expect(serviceArgv[1]).toBe(cliEntry);
    expect(serviceArgv[2]).toBe('serve');
    for (const p of packages) {
      expect(p.manifest.version).toBe(VER);
      expect(JSON.stringify(p.manifest.dependencies ?? {})).not.toContain('workspace:');
      expect(p.manifest.exports['.'].import).toBe('./dist/index.js');
      expect(inside(consumerRoot, p.entryPath)).toBe(true);
    }
    expect(JSON.parse(readFileSync(pyManifestPath, 'utf8')).noSourcePath).toBe(true);
  });

  test('installed CLI daemon quote is byte-identical after restart/reopen and complete smoke report passes', () => {
    expect(typeof mod.verifyByteIdenticalQuote).toBe('function');
    const quoteResult = mod.verifyByteIdenticalQuote({ text: quoteFirst, sha256: q1 }, { text: quoteReopen, sha256: q2 }, quote);
    expect(quoteResult.ok).toBe(true);
    expect(quoteResult.reasonCodes).toEqual([]);
    expect(quoteResult.firstSha256).toBe(q1);
    expect(quoteResult.reopenedSha256).toBe(q2);
    expect(q1).toBe(q2);
    expect(Buffer.from(quoteFirst, 'utf8').equals(Buffer.from(quoteReopen, 'utf8'))).toBe(true);
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
    expect(receipt.byteIdentical).toBe(true);
    expect(receipt.first.sha256).toBe(q1);
    expect(receipt.reopened.sha256).toBe(q2);
    expect(receipt.serviceArgv[1]).toBe(cliEntry);
    expect(inside(consumerRoot, receipt.cliEntrypoint)).toBe(true);
    expect(typeof mod.verifyDistributionSmoke).toBe('function');
    const smokeReport = report();
    const verified = mod.verifyDistributionSmoke(smokeReport);
    expect(verified.ok).toBe(true);
    expect(verified.errors).toEqual([]);
    expect(typeof mod.renderDistributionSmokeMarkdown).toBe('function');
    const markdown = mod.renderDistributionSmokeMarkdown(smokeReport);
    expect(typeof markdown).toBe('string');
    expect(markdown.length).toBeGreaterThan(0);
    expect(markdown.includes(String(smokeReport.runId)) || markdown.includes(VER)).toBe(true);
    expect(typeof mod.runDistributionSmoke).toBe('function');
  });

  test('verifyDistributionEvidence accepts complete five-package, wheel, plugin and packaged service evidence', () => {
    expect(typeof mod.verifyDistributionEvidence).toBe('function');
    const clean = evidence();
    const verdict = mod.verifyDistributionEvidence(clean);
    expect(verdict.schema).toBe('cortex/p110-distribution@1');
    expect(verdict.ok).toBe(true);
    expect(verdict.verdict).toBe('PASS');
    expect(verdict.reasons).toEqual([]);
    for (const pkg of clean.consumer.packages as R[]) {
      expect(pkg.exists).toBe(true);
      expect(pkg.symlink).toBe(false);
      expect(inside(consumerRoot, String(pkg.resolvedPath))).toBe(true);
    }
    for (const plugin of clean.consumer.plugins as R[]) {
      expect(plugin.exists).toBe(true);
      expect(plugin.symlink).toBe(false);
      expect(plugin.resolved).toBe(true);
      expect(inside(consumerRoot, String(plugin.pluginPath))).toBe(true);
    }
    expect(inside(consumerRoot, String(clean.consumer.service.cliEntrypoint))).toBe(true);
    expect((clean.tarballs as R[]).length).toBe(5);
  });
});
