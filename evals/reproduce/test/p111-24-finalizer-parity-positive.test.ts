/**
 * Wave 111 p111-24 (Lane 8, positive) — End-to-end positive control for the
 * finalizer regression parity harness at evals/reproduce/src/p111-finalizer-parity.ts.
 *
 * Runs the harness against the real candidate tree and the shared
 * evals/conformance/fixtures/p111-quantity-parity.json corpus without any
 * mocking or module stubbing. Confirms:
 *   A. p63/p74 combined-budget closure cases all pass with zero budget errors;
 *   B. the public declaration parity gate is clean;
 *   C. Bun and Python observers agree byte-for-byte on quantity relations,
 *      canonical fence renders and canonical omission receipt lines, and match
 *      the frozen fixture expectations.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  P111_BUDGET_PROFILES,
  P111_FINALIZER_PARITY_SCHEMA,
  P111_FINALIZER_ROUTES,
  P111_QUANTITY_PARITY_PATH,
  P111_QUANTITY_PARITY_SCHEMA,
  P111_RUNTIMES,
  canonicalP111Json,
  runP111FinalizerParity,
} from '../src/p111-finalizer-parity.ts';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const FIXTURE_PATH = join(REPO_ROOT, P111_QUANTITY_PARITY_PATH);
const TMP_BASE = existsSync('/tmp/opencode') ? '/tmp/opencode' : tmpdir();
const WORK_ROOT = mkdtempSync(join(TMP_BASE, 'p111-24-finalizer-parity-'));
const WORK_DIR = join(WORK_ROOT, 'work');
const TSC_BIN = join(REPO_ROOT, 'node_modules', '.bin', 'tsc');

afterAll(() => {
  rmSync(WORK_ROOT, { recursive: true, force: true });
});

function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).length;
}

function countOccurrences(text: string, needle: string): number {
  let count = 0;
  let index = 0;
  while (true) {
    const next = text.indexOf(needle, index);
    if (next < 0) return count;
    count += 1;
    index = next + needle.length;
  }
}

describe('p111-24 finalizer parity positive control', () => {
  test('exports the frozen parity schema and deterministic canonical JSON serializer', () => {
    expect(P111_FINALIZER_PARITY_SCHEMA).toBe('cortex/p111-finalizer-parity@1');
    expect(typeof P111_QUANTITY_PARITY_SCHEMA).toBe('string');
    expect(P111_QUANTITY_PARITY_SCHEMA.length).toBeGreaterThan(0);
    expect(P111_QUANTITY_PARITY_PATH).toBe('evals/conformance/fixtures/p111-quantity-parity.json');
    expect([...P111_BUDGET_PROFILES]).toEqual(['tight', 'normal', 'conflict']);
    expect([...P111_RUNTIMES]).toEqual(['bun', 'python']);
    expect(P111_FINALIZER_ROUTES.length).toBeGreaterThan(0);
    expect(P111_FINALIZER_ROUTES).toContain('single_scope');
    expect(P111_FINALIZER_ROUTES).toContain('empty');

    const serialized = canonicalP111Json({
      zeta: 'last',
      alpha: { delta: 4, beta: 'two' },
      unicode: 'naïve — 数据',
      rational: '3/2',
    });
    expect(serialized).toBe(
      '{"alpha":{"beta":"two","delta":4},"rational":"3/2","unicode":"naïve — 数据","zeta":"last"}',
    );
    expect(serialized.endsWith('\n')).toBe(false);
    expect(canonicalP111Json(JSON.parse(serialized))).toBe(serialized);
  });

  test('runs all three gates end-to-end with zero violations and exact cross-runtime byte parity', async () => {
    expect(existsSync(FIXTURE_PATH)).toBe(true);
    const fixtureBytes = readFileSync(FIXTURE_PATH);
    const fixtureText = fixtureBytes.toString('utf8');
    const fixtureSha256 = sha256Hex(fixtureBytes);
    const fixtureDocument = JSON.parse(fixtureText) as Record<string, unknown>;
    expect(fixtureDocument).toBeTruthy();
    expect(typeof fixtureDocument).toBe('object');

    const options = {
      parentRoot: REPO_ROOT,
      candidateRoot: REPO_ROOT,
      quantityParityPath: FIXTURE_PATH,
      workDir: WORK_DIR,
      keepTemp: true,
      ...(existsSync(TSC_BIN) ? { tscBin: TSC_BIN } : {}),
    };
    const receipt = await runP111FinalizerParity(options);

    // Top-level fail-closed receipt.
    expect(receipt.schema).toBe(P111_FINALIZER_PARITY_SCHEMA);
    expect(receipt.ok).toBe(true);
    expect(receipt.passed).toBe(true);
    expect(receipt.reasons).toEqual([]);
    expect(receipt.fixtureSha256).toBe(fixtureSha256);
    expect(receipt.workDirRemoved).toBe(false);
    expect(Object.keys(receipt.evidenceDigests).length).toBeGreaterThan(0);

    // Gate A: p63/p74 combined budget closure with zero violations.
    expect(receipt.budget.ok).toBe(true);
    expect(receipt.budget.errors).toEqual([]);
    expect(receipt.budget.invariantIds.length).toBeGreaterThan(0);
    expect(receipt.budget.cases.length).toBeGreaterThanOrEqual(6);
    const surfaces = new Set(receipt.budget.cases.map((entry) => entry.surface));
    const profiles = new Set(receipt.budget.cases.map((entry) => entry.profile));
    expect(surfaces.has('p63')).toBe(true);
    expect(surfaces.has('p74')).toBe(true);
    for (const profile of ['tight', 'normal', 'conflict'] as const) {
      expect(profiles.has(profile)).toBe(true);
    }
    const caseIds = new Set<string>();
    for (const entry of receipt.budget.cases) {
      expect(entry.id.length).toBeGreaterThan(0);
      expect(caseIds.has(entry.id)).toBe(false);
      caseIds.add(entry.id);
      expect(entry.passed).toBe(true);
      expect(Array.isArray(entry.reasons)).toBe(true);
      expect(Number.isInteger(entry.maxTokens)).toBe(true);
      expect(Number.isInteger(entry.transportOverheadTokens)).toBe(true);
      expect(Number.isInteger(entry.effectiveBudget)).toBe(true);
      expect(entry.effectiveBudget).toBe(
        Math.max(0, entry.maxTokens - entry.transportOverheadTokens),
      );
      expect(entry.combinedVisibleTokens).toBeLessThanOrEqual(entry.effectiveBudget);
      expect(entry.fenceBytes).toBe(utf8Length(entry.canonicalFenceBytes));
      expect(entry.fenceTokens).toBeGreaterThanOrEqual(0);
      expect(entry.keptIds).toEqual(entry.expectedKeptIds);
      expect(new Set(entry.keptIds).size).toBe(entry.keptIds.length);
      for (const keptId of entry.keptIds) {
        expect(entry.omittedIds).not.toContain(keptId);
      }
      if (entry.fenceBytes === 0) {
        expect(entry.canonicalFenceBytes).toBe('');
        expect(entry.keptIds).toEqual([]);
        expect(entry.fenceTokens).toBe(0);
      } else {
        expect(countOccurrences(entry.canonicalFenceBytes, '<cortex_data_only')).toBe(1);
        expect(countOccurrences(entry.canonicalFenceBytes, '</cortex_data_only>')).toBe(1);
        expect(entry.canonicalFenceBytes.startsWith('<cortex_data_only')).toBe(true);
        expect(entry.canonicalFenceBytes.endsWith('</cortex_data_only>')).toBe(true);
      }
    }

    // Gate B: public declaration parity between parent and candidate roots.
    expect(receipt.declarations.ok).toBe(true);
    expect(receipt.declarations.emptyDeclarationDiff).toBe(true);
    expect(receipt.declarations.status).toBe('empty');
    expect(receipt.declarations.reasons).toEqual([]);
    expect(receipt.declarations.parentDeclarationCount).toBeGreaterThan(0);
    expect(receipt.declarations.candidateDeclarationCount).toBe(
      receipt.declarations.parentDeclarationCount,
    );

    // Gate C: cross-runtime quantity, fence and omission byte parity.
    const cross = receipt.crossRuntime;
    expect(cross.ok).toBe(true);
    expect(cross.fixtureSha256).toBe(fixtureSha256);
    expect(cross.quantity.ok).toBe(true);
    expect(cross.quantity.bunPythonIdentical).toBe(true);
    expect(cross.quantity.expectedMatched).toBe(true);
    expect(cross.quantity.mismatchedIds).toEqual([]);
    expect(cross.quantity.reasons).toEqual([]);
    expect(cross.quantity.vectorsCompared).toBeGreaterThan(0);
    expect(cross.canonicalBytes.ok).toBe(true);
    expect(cross.canonicalBytes.fenceIdentical).toBe(true);
    expect(cross.canonicalBytes.omissionIdentical).toBe(true);
    expect(cross.canonicalBytes.mismatchedIds).toEqual([]);
    expect(cross.canonicalBytes.reasons).toEqual([]);
    expect(cross.canonicalBytes.vectorCount).toBeGreaterThan(0);

    expect(cross.bun).not.toBeNull();
    expect(cross.python).not.toBeNull();
    const bun = cross.bun!;
    const python = cross.python!;
    for (const observed of [bun, python]) {
      expect(observed.childStatus).toBe(0);
      expect(observed.childExitCode).toBe(0);
      expect(observed.timedOut).toBe(false);
      expect(observed.fixtureSha256).toBe(fixtureSha256);
      expect(observed.modulePath.length).toBeGreaterThan(0);
      expect(observed.moduleRealpath.length).toBeGreaterThan(0);
      expect(observed.quantityCanonicalBytes.length).toBeGreaterThan(0);
      expect(observed.fenceCanonicalBytes.length).toBeGreaterThan(0);
      expect(observed.omissionCanonicalBytes.length).toBeGreaterThan(0);
      expect(observed.runtimeCanonicalBytes.length).toBeGreaterThan(0);
      expect(observed.runtimeCanonicalSha256).toBe(
        sha256Hex(observed.runtimeCanonicalBytes),
      );
      expect(Object.keys(observed.vectors).length).toBeGreaterThan(0);
      for (const vector of Object.values(observed.vectors)) {
        expect(vector.sha256).toBe(sha256Hex(vector.canonicalBytes));
      }
    }
    expect(bun.runtime).toBe('bun');
    expect(python.runtime).toBe('python');
    expect(bun.quantityCanonicalBytes).toBe(python.quantityCanonicalBytes);
    expect(bun.fenceCanonicalBytes).toBe(python.fenceCanonicalBytes);
    expect(bun.omissionCanonicalBytes).toBe(python.omissionCanonicalBytes);
    expect(bun.runtimeCanonicalBytes).toBe(python.runtimeCanonicalBytes);
    expect(bun.runtimeCanonicalSha256).toBe(python.runtimeCanonicalSha256);
    expect(Object.keys(bun.vectors).sort()).toEqual(Object.keys(python.vectors).sort());
    for (const id of Object.keys(bun.vectors)) {
      expect(bun.vectors[id]!.canonicalBytes).toBe(python.vectors[id]!.canonicalBytes);
      expect(bun.vectors[id]!.sha256).toBe(python.vectors[id]!.sha256);
    }
  }, 120_000);
});
