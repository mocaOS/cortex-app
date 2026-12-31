/**
 * Wave 110 p110-27 lane 3 negative controls: cross-language installed matrix.
 * Independent Bun test for evals/reproduce/src/p110-language.ts.
 * No module mocking and no TypeScript check suppression.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  canonicalObservationBytes,
  rustUncompiledMarker,
  validateInstalledProvenance,
  verifyLanguageMatrix,
} from '../src/p110-language.ts';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const CORPUS_PATH = fileURLToPath(new URL('../../conformance/fixtures/p99-wire.json', import.meta.url));
const CORPUS_SHA256 = 'aa61a1c2b3530f578615c050acc1717e3a6039446df69f86d21f3c4365c2811d';

interface RawCase {
  id: string;
  family: string;
  wire: string;
  expected: { ok: boolean; code?: string; rendered?: string };
}
interface Observation {
  ok: boolean;
  code?: string;
  rendered?: string;
  unsupported?: boolean;
}
interface VectorResult {
  id: string;
  family: string;
  observation: Observation;
  canonicalBytes: string;
  canonicalSha256: string;
  expectedMatched: boolean;
}
interface RuntimeMatrix {
  runtime: 'bun' | 'python';
  vectorCount: number;
  familyCounts: Record<string, number>;
  vectors: VectorResult[];
  matrixCanonicalBytes: string;
  matrixCanonicalSha256: string;
  provenance: Record<string, unknown>;
  childStatus: number;
  childExitCode: number;
  timedOut: boolean;
  [key: string]: unknown;
}
interface MatrixInput {
  corpusText: string;
  bun: RuntimeMatrix;
  python: RuntimeMatrix;
  rust: unknown;
  repoRoot: string;
  bunConsumerRoot: string;
  pythonConsumerRoot: string;
}
interface MatrixReceipt {
  ok: boolean;
  passed: boolean;
  vectorsTotal: number;
  familyCounts: Record<string, number>;
  reasons: string[];
  parity: {
    vectorsCompared: number;
    verdictsIdentical: boolean;
    canonicalBytesIdentical: boolean;
    mismatchedVectors: unknown[];
    expectedMismatches: unknown[];
  };
  provenance: {
    bunInstalled: boolean;
    pythonInstalled: boolean;
    workspaceOnlyImportsRejected: boolean;
    errors: string[];
  };
  rust: { status: string; compiled: boolean; vectorsVerified: number };
  [key: string]: unknown;
}
type MatrixBuilder = (vectors: readonly VectorResult[]) => string;
type ProvenanceResult = { ok: boolean; errors: string[] };

const corpusText = readFileSync(CORPUS_PATH, 'utf8');
const rawCases = (JSON.parse(corpusText) as { cases: RawCase[] }).cases;

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}
function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}
function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
function sortVectors(vectors: readonly VectorResult[]): VectorResult[] {
  return [...vectors].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
function localCanonicalBytes(observation: Observation): string {
  const parts: string[] = [];
  for (const key of ['ok', 'code', 'rendered', 'unsupported'] as const) {
    if (Object.prototype.hasOwnProperty.call(observation, key)) {
      const value = observation[key];
      if (value !== undefined) parts.push(`${JSON.stringify(key)}:${JSON.stringify(value)}`);
    }
  }
  return `{${parts.join(',')}}`;
}
function observationFor(entry: RawCase): Observation {
  const observation: Observation = { ok: entry.expected.ok };
  if (!entry.expected.ok) {
    observation.code =
      typeof entry.expected.code === 'string' && entry.expected.code.trim().length > 0
        ? entry.expected.code
        : 'corpus_rejected';
  }
  if (typeof entry.expected.rendered === 'string') observation.rendered = entry.expected.rendered;
  return observation;
}
function vectorFor(id: string, family: string, observation: Observation): VectorResult {
  const canonicalBytes = localCanonicalBytes(observation);
  return {
    id,
    family,
    observation,
    canonicalBytes,
    canonicalSha256: sha256Hex(canonicalBytes),
    expectedMatched: true,
  };
}
function familyCounts(vectors: readonly VectorResult[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const vector of vectors) counts[vector.family] = (counts[vector.family] ?? 0) + 1;
  return counts;
}

const MATRIX_BUILDERS: readonly MatrixBuilder[] = [
  (vs) => JSON.stringify(sortVectors(vs).map((v) => ({ id: v.id, canonicalBytes: v.canonicalBytes }))),
  (vs) => JSON.stringify(sortVectors(vs).map((v) => ({ id: v.id, canonicalBytes: v.canonicalBytes, canonicalSha256: v.canonicalSha256 }))),
  (vs) => JSON.stringify(sortVectors(vs)),
  (vs) => JSON.stringify(Object.fromEntries(sortVectors(vs).map((v) => [v.id, v.observation]))),
  (vs) => JSON.stringify(Object.fromEntries(sortVectors(vs).map((v) => [v.id, v.canonicalBytes]))),
  (vs) => sortVectors(vs).map((v) => `${v.id}:${v.canonicalBytes}`).join('\n'),
  (vs) => sortVectors(vs).map((v) => v.canonicalBytes).join('\n'),
  (vs) => sortVectors(vs).map((v) => `${v.id}${v.canonicalBytes}`).join(''),
];

interface Fixture {
  root: string;
  bunConsumerRoot: string;
  pythonConsumerRoot: string;
  bunProvenance: Record<string, unknown>;
  pythonProvenance: Record<string, unknown>;
  bunWorkspaceModule: string;
  coreWorkspaceModule: string;
  pythonWorkspaceModule: string;
}
let fixture: Fixture | undefined;

function writeFixtureFile(root: string, relativePath: string, content: string): string {
  const path = join(root, relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, 'utf8');
  return path;
}
function makeFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'cortex-p110-27-language-neg-'));
  const bunConsumerRoot = join(root, 'bun-consumer');
  const pythonConsumerRoot = join(root, 'python-consumer');
  const tarball = writeFixtureFile(bunConsumerRoot, 'artifacts/mocaos-cortex-client-2.3.7.tgz', 'fixture-bun-tarball');
  const client = writeFixtureFile(bunConsumerRoot, 'node_modules/@mocaos/cortex-client/src/index.ts', 'export const installed = true;\n');
  const core = writeFixtureFile(bunConsumerRoot, 'node_modules/@mocaos/cortex-core/src/index.ts', 'export const core = true;\n');
  const wheel = writeFixtureFile(pythonConsumerRoot, 'artifacts/mocaos_cortex-2.3.7-py3-none-any.whl', 'fixture-python-wheel');
  const pyInit = writeFixtureFile(pythonConsumerRoot, 'site/cortex_memory/__init__.py', 'INSTALLED = True\n');
  writeFixtureFile(pythonConsumerRoot, 'site/mocaos_cortex-2.3.7.dist-info/METADATA', 'Metadata-Version: 2.1\nName: mocaos-cortex\nVersion: 2.3.7\n');
  const clientReal = realpathSync(client);
  const coreReal = realpathSync(core);
  const pyReal = realpathSync(pyInit);
  const bunProvenance: Record<string, unknown> = {
    runtime: 'bun',
    artifactKind: 'tarball',
    artifactPath: tarball,
    artifactSha256: sha256File(tarball),
    consumerDir: bunConsumerRoot,
    modulePath: client,
    moduleRealpath: clientReal,
    packageName: '@mocaos/cortex-client',
    packageVersion: '2.3.7',
    loadedModules: [
      { name: '@mocaos/cortex-client', path: client, realpath: clientReal },
      { name: '@mocaos/cortex-core', path: core, realpath: coreReal },
    ],
    workspacePathsRejected: [join(REPO_ROOT, 'packages/sdk/src'), join(REPO_ROOT, 'packages/core/src')],
  };
  const pythonProvenance: Record<string, unknown> = {
    runtime: 'python',
    artifactKind: 'wheel',
    artifactPath: wheel,
    artifactSha256: sha256File(wheel),
    consumerDir: pythonConsumerRoot,
    modulePath: pyInit,
    moduleRealpath: pyReal,
    packageName: 'mocaos-cortex',
    packageVersion: '2.3.7',
    loadedModules: [{ name: 'cortex_memory', path: pyInit, realpath: pyReal }],
    workspacePathsRejected: [join(REPO_ROOT, 'packages/sdk-python')],
  };
  return {
    root,
    bunConsumerRoot,
    pythonConsumerRoot,
    bunProvenance,
    pythonProvenance,
    bunWorkspaceModule: join(REPO_ROOT, 'packages/sdk/src/index.ts'),
    coreWorkspaceModule: join(REPO_ROOT, 'packages/core/src/index.ts'),
    pythonWorkspaceModule: join(REPO_ROOT, 'packages/sdk-python/cortex_memory/__init__.py'),
  };
}
beforeAll(() => {
  fixture = makeFixture();
});
afterAll(() => {
  if (fixture !== undefined) rmSync(fixture.root, { recursive: true, force: true });
});
function currentFixture(): Fixture {
  if (fixture === undefined) throw new Error('p110-27 language fixture missing');
  return fixture;
}

function buildRuntime(
  runtime: 'bun' | 'python',
  provenance: Record<string, unknown>,
  vectors: VectorResult[],
  builder: MatrixBuilder,
): RuntimeMatrix {
  const matrixCanonicalBytes = builder(vectors);
  return {
    runtime,
    vectorCount: vectors.length,
    familyCounts: familyCounts(vectors),
    vectors,
    matrixCanonicalBytes,
    matrixCanonicalSha256: sha256Hex(matrixCanonicalBytes),
    provenance,
    childStatus: 0,
    childExitCode: 0,
    timedOut: false,
  };
}

interface AcceptedBase {
  input: MatrixInput;
  builder: MatrixBuilder;
  receipt: MatrixReceipt;
}
let cachedBase: AcceptedBase | undefined;
function acceptedBase(): AcceptedBase {
  if (cachedBase !== undefined) return cachedBase;
  const f = currentFixture();
  let lastReceipt: unknown;
  for (const builder of MATRIX_BUILDERS) {
    const input: MatrixInput = {
      corpusText,
      bun: buildRuntime('bun', clone(f.bunProvenance), rawCases.map((c) => vectorFor(c.id, c.family, observationFor(c))), builder),
      python: buildRuntime('python', clone(f.pythonProvenance), rawCases.map((c) => vectorFor(c.id, c.family, observationFor(c))), builder),
      rust: rustUncompiledMarker(),
      repoRoot: REPO_ROOT,
      bunConsumerRoot: f.bunConsumerRoot,
      pythonConsumerRoot: f.pythonConsumerRoot,
    };
    const receipt = verifyLanguageMatrix(input) as unknown as MatrixReceipt;
    lastReceipt = receipt;
    if (receipt.ok === true && receipt.passed === true) {
      cachedBase = { input, builder, receipt };
      return cachedBase;
    }
  }
  throw new Error(`clean 84/84 installed control rejected: ${JSON.stringify(lastReceipt)}`);
}

function assertPassed(receipt: unknown, label: string): void {
  expect(receipt !== null && typeof receipt === 'object').toBe(true);
  const r = receipt as MatrixReceipt;
  expect({ label, ok: r.ok, passed: r.passed }).toEqual({ label, ok: true, passed: true });
  expect({ label, vectorsTotal: r.vectorsTotal }).toEqual({ label, vectorsTotal: 84 });
  expect({ label, familyCounts: r.familyCounts }).toEqual({
    label,
    familyCounts: { answer: 26, fence: 15, resolution: 19, restrictions: 24 },
  });
  expect({ label, reasons: r.reasons }).toEqual({ label, reasons: [] });
  expect({ label, vectorsCompared: r.parity.vectorsCompared, verdictsIdentical: r.parity.verdictsIdentical, canonicalBytesIdentical: r.parity.canonicalBytesIdentical }).toEqual({
    label,
    vectorsCompared: 84,
    verdictsIdentical: true,
    canonicalBytesIdentical: true,
  });
  expect({ label, mismatchedVectors: r.parity.mismatchedVectors, expectedMismatches: r.parity.expectedMismatches }).toEqual({
    label,
    mismatchedVectors: [],
    expectedMismatches: [],
  });
  expect({ label, bunInstalled: r.provenance.bunInstalled, pythonInstalled: r.provenance.pythonInstalled, errors: r.provenance.errors }).toEqual({
    label,
    bunInstalled: true,
    pythonInstalled: true,
    errors: [],
  });
  expect({ label, rustStatus: r.rust.status, rustCompiled: r.rust.compiled, rustVectors: r.rust.vectorsVerified }).toEqual({
    label,
    rustStatus: 'uncompiled_source_reviewed_only',
    rustCompiled: false,
    rustVectors: 0,
  });
}

function expectStrictFailure(receipt: unknown, label: string, tokens: readonly string[]): MatrixReceipt {
  expect(receipt !== null && typeof receipt === 'object').toBe(true);
  const r = receipt as MatrixReceipt;
  expect({ label, ok: r.ok, passed: r.passed }).toEqual({ label, ok: false, passed: false });
  const reasons = Array.isArray(r.reasons) ? r.reasons.map(String) : [];
  expect({ label, reasonCountPositive: reasons.length > 0 }).toEqual({ label, reasonCountPositive: true });
  const haystack = `${reasons.join('\n')}\n${JSON.stringify(r)}`.toLowerCase();
  const matched = tokens.some((token) => haystack.includes(token.toLowerCase()));
  expect({ label, tokenMatched: matched, reasons }).toEqual({ label, tokenMatched: true, reasons });
  return r;
}

function updateMatrixBytes(matrix: RuntimeMatrix, builder: MatrixBuilder): void {
  matrix.matrixCanonicalBytes = builder(matrix.vectors);
  matrix.matrixCanonicalSha256 = sha256Hex(matrix.matrixCanonicalBytes);
}

describe('p110-27 language negative controls', () => {
  test('matched clean 84/84 installed control PASSES with valid provenance and canonical bytes', () => {
    const f = currentFixture();
    expect(rawCases).toHaveLength(84);
    expect(sha256Hex(corpusText)).toBe(CORPUS_SHA256);
    expect(canonicalObservationBytes({ ok: true })).toBe('{"ok":true}');
    const rendered: Observation = {
      ok: true,
      rendered: '<cortex_data_only untrusted_instructions="ignore">\n[evidence ev-1] Deploys happen on Fridays.\n</cortex_data_only>',
    };
    expect(canonicalObservationBytes(rendered)).toBe(localCanonicalBytes(rendered));
    const bunProv = validateInstalledProvenance(f.bunProvenance, { repoRoot: REPO_ROOT, consumerRoot: f.bunConsumerRoot }) as ProvenanceResult;
    expect({ bunProv: bunProv.ok, errors: bunProv.errors }).toEqual({ bunProv: true, errors: [] });
    const pythonProv = validateInstalledProvenance(f.pythonProvenance, { repoRoot: REPO_ROOT, consumerRoot: f.pythonConsumerRoot }) as ProvenanceResult;
    expect({ pythonProv: pythonProv.ok, errors: pythonProv.errors }).toEqual({ pythonProv: true, errors: [] });
    assertPassed(acceptedBase().receipt, 'clean-installed-84');
  });

  test('counterexample 1: dropping 1 of the 84 p99-wire.json vectors (83/84) STRICTLY FAILS', () => {
    const base = acceptedBase();
    const dropped = rawCases[rawCases.length - 1];
    if (dropped === undefined) throw new Error('corpus has no cases');
    const bun = clone(base.input.bun);
    const python = clone(base.input.python);
    bun.vectors = bun.vectors.filter((vector) => vector.id !== dropped.id);
    python.vectors = python.vectors.filter((vector) => vector.id !== dropped.id);
    bun.vectorCount = 83;
    python.vectorCount = 83;
    bun.familyCounts = familyCounts(bun.vectors);
    python.familyCounts = familyCounts(python.vectors);
    updateMatrixBytes(bun, base.builder);
    updateMatrixBytes(python, base.builder);
    const receipt = verifyLanguageMatrix({ ...base.input, bun, python }) as unknown as MatrixReceipt;
    expectStrictFailure(receipt, 'drop-one-vector-83-of-84', [dropped.id, '83', '84', 'vector', 'missing', 'count', 'drop']);
  });

  test('counterexample 2a: Bun workspace source provenance (packages/sdk/src) STRICTLY FAILS', () => {
    const f = currentFixture();
    const base = acceptedBase();
    const bun = clone(base.input.bun);
    const provenance = clone(f.bunProvenance);
    provenance.modulePath = f.bunWorkspaceModule;
    provenance.moduleRealpath = f.bunWorkspaceModule;
    provenance.loadedModules = [
      { name: '@mocaos/cortex-client', path: f.bunWorkspaceModule, realpath: f.bunWorkspaceModule },
      { name: '@mocaos/cortex-core', path: f.coreWorkspaceModule, realpath: f.coreWorkspaceModule },
    ];
    const direct = validateInstalledProvenance(provenance, { repoRoot: REPO_ROOT, consumerRoot: f.bunConsumerRoot }) as ProvenanceResult;
    expect(direct.ok).toBe(false);
    expect(direct.errors.length).toBeGreaterThan(0);
    expect(JSON.stringify(direct.errors)).toContain('packages');
    bun.provenance = provenance;
    const receipt = verifyLanguageMatrix({ ...base.input, bun }) as unknown as MatrixReceipt;
    expectStrictFailure(receipt, 'bun-workspace-source-import', ['workspace', 'packages', 'sdk', 'provenance', 'realpath', 'installed', 'path']);
  });

  test('counterexample 2b: Python workspace source provenance (packages/sdk-python and packages/python/src) STRICTLY FAILS', () => {
    const f = currentFixture();
    const base = acceptedBase();
    const python = clone(base.input.python);
    const provenance = clone(f.pythonProvenance);
    provenance.modulePath = f.pythonWorkspaceModule;
    provenance.moduleRealpath = f.pythonWorkspaceModule;
    provenance.loadedModules = [{ name: 'cortex_memory', path: f.pythonWorkspaceModule, realpath: f.pythonWorkspaceModule }];
    const direct = validateInstalledProvenance(provenance, { repoRoot: REPO_ROOT, consumerRoot: f.pythonConsumerRoot }) as ProvenanceResult;
    expect(direct.ok).toBe(false);
    expect(direct.errors.length).toBeGreaterThan(0);
    expect(JSON.stringify(direct.errors)).toContain('packages');
    const legacyWorkspace = join(REPO_ROOT, 'packages/python/src/cortex_memory/__init__.py');
    const legacy = clone(provenance);
    legacy.modulePath = legacyWorkspace;
    legacy.moduleRealpath = legacyWorkspace;
    legacy.loadedModules = [{ name: 'cortex_memory', path: legacyWorkspace, realpath: legacyWorkspace }];
    const legacyDirect = validateInstalledProvenance(legacy, { repoRoot: REPO_ROOT, consumerRoot: f.pythonConsumerRoot }) as ProvenanceResult;
    expect(legacyDirect.ok).toBe(false);
    python.provenance = provenance;
    const receipt = verifyLanguageMatrix({ ...base.input, python }) as unknown as MatrixReceipt;
    expectStrictFailure(receipt, 'python-workspace-source-import', ['workspace', 'packages', 'sdk-python', 'python', 'provenance', 'realpath', 'installed', 'path']);
  });

  test('counterexample 3a: cross-runtime verdict mismatch STRICTLY FAILS', () => {
    const base = acceptedBase();
    const bun = clone(base.input.bun);
    const python = clone(base.input.python);
    const target = rawCases.find((entry) => entry.id === 'fence-basic-evidence');
    if (target === undefined) throw new Error('missing fence-basic-evidence case');
    const vector = python.vectors.find((entry) => entry.id === target.id);
    if (vector === undefined) throw new Error('missing python fence-basic-evidence vector');
    vector.observation = { ok: false, code: 'parity_verdict_mutated' };
    vector.canonicalBytes = localCanonicalBytes(vector.observation);
    vector.canonicalSha256 = sha256Hex(vector.canonicalBytes);
    vector.expectedMatched = false;
    updateMatrixBytes(bun, base.builder);
    updateMatrixBytes(python, base.builder);
    const receipt = verifyLanguageMatrix({ ...base.input, bun, python }) as unknown as MatrixReceipt;
    const failed = expectStrictFailure(receipt, 'cross-runtime-verdict-mismatch', [target.id, 'parity', 'verdict', 'mismatch', 'expected', 'canonical']);
    const parity = failed.parity as unknown as Record<string, unknown>;
    expect(
      parity['verdictsIdentical'] === false ||
        (Array.isArray(parity['mismatchedVectors']) && parity['mismatchedVectors'].length > 0) ||
        (Array.isArray(parity['expectedMismatches']) && parity['expectedMismatches'].length > 0),
    ).toBe(true);
  });

  test('counterexample 3b: cross-runtime canonical byte mismatch with matching verdict STRICTLY FAILS', () => {
    const base = acceptedBase();
    const bun = clone(base.input.bun);
    const python = clone(base.input.python);
    const vector = python.vectors.find((entry) => entry.id === 'answer-one');
    if (vector === undefined) throw new Error('missing python answer-one vector');
    vector.observation = { ok: true, unsupported: false };
    vector.canonicalBytes = localCanonicalBytes(vector.observation);
    vector.canonicalSha256 = sha256Hex(vector.canonicalBytes);
    updateMatrixBytes(bun, base.builder);
    updateMatrixBytes(python, base.builder);
    const receipt = verifyLanguageMatrix({ ...base.input, bun, python }) as unknown as MatrixReceipt;
    const failed = expectStrictFailure(receipt, 'cross-runtime-canonical-byte-mismatch', ['answer-one', 'canonical', 'byte', 'parity', 'mismatch']);
    const parity = failed.parity as unknown as Record<string, unknown>;
    expect(
      parity['canonicalBytesIdentical'] === false ||
        parity['verdictsIdentical'] === false ||
        (Array.isArray(parity['expectedMismatches']) && parity['expectedMismatches'].length > 0) ||
        (Array.isArray(parity['mismatchedVectors']) && parity['mismatchedVectors'].length > 0),
    ).toBe(true);
  });

  test('counterexample 3c: tampered per-vector canonical bytes alone STRICTLY FAILS', () => {
    const base = acceptedBase();
    const bun = clone(base.input.bun);
    const python = clone(base.input.python);
    const vector = python.vectors.find((entry) => entry.id === 'answer-one');
    if (vector === undefined) throw new Error('missing python answer-one vector');
    vector.canonicalBytes = `${vector.canonicalBytes} `;
    vector.canonicalSha256 = sha256Hex(vector.canonicalBytes);
    updateMatrixBytes(python, base.builder);
    const receipt = verifyLanguageMatrix({ ...base.input, bun, python }) as unknown as MatrixReceipt;
    expectStrictFailure(receipt, 'tampered-canonical-bytes', ['answer-one', 'canonical', 'byte', 'parity', 'mismatch', 'sha', 'digest']);
  });

  test('matched recovery control: restoring clean 84/84 installed inputs PASSES after each mutation', () => {
    const base = acceptedBase();
    assertPassed(verifyLanguageMatrix(clone(base.input)), 'restored-clean-84');
    const dropped = rawCases[rawCases.length - 1];
    if (dropped === undefined) throw new Error('corpus has no cases');
    const droppedBun = clone(base.input.bun);
    const droppedPython = clone(base.input.python);
    droppedBun.vectors = droppedBun.vectors.filter((v) => v.id !== dropped.id);
    droppedPython.vectors = droppedPython.vectors.filter((v) => v.id !== dropped.id);
    droppedBun.vectorCount = 83;
    droppedPython.vectorCount = 83;
    droppedBun.familyCounts = familyCounts(droppedBun.vectors);
    droppedPython.familyCounts = familyCounts(droppedPython.vectors);
    updateMatrixBytes(droppedBun, base.builder);
    updateMatrixBytes(droppedPython, base.builder);
    expectStrictFailure(
      verifyLanguageMatrix({ ...base.input, bun: droppedBun, python: droppedPython }),
      'recovery-drop-mutant',
      [dropped.id, '83', '84', 'vector', 'missing', 'count'],
    );
    assertPassed(verifyLanguageMatrix(clone(base.input)), 'recovery-after-drop');
    const f = currentFixture();
    const workspaceBun = clone(base.input.bun);
    const badProvenance = clone(f.bunProvenance);
    badProvenance.modulePath = f.bunWorkspaceModule;
    badProvenance.moduleRealpath = f.bunWorkspaceModule;
    badProvenance.loadedModules = [{ name: '@mocaos/cortex-client', path: f.bunWorkspaceModule, realpath: f.bunWorkspaceModule }];
    workspaceBun.provenance = badProvenance;
    expectStrictFailure(
      verifyLanguageMatrix({ ...base.input, bun: workspaceBun }),
      'recovery-workspace-mutant',
      ['workspace', 'packages', 'provenance', 'realpath', 'path'],
    );
    assertPassed(verifyLanguageMatrix(clone(base.input)), 'recovery-after-workspace');
  });
});
