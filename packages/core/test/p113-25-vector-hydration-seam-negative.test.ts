/**
 * Wave 113 lane 1 negative controls: internal vector hydration seam.
 *
 * Behavior guards force three vector replay fallback reasons through real
 * SQLite state with no module mocking:
 *   1. a missing change-log sequence (gap_pruned)
 *   2. more than 512 committed change-log rows (delta_exceeds_max_rows)
 *   3. an epoch/marker mismatch over an otherwise replayable delta (raw_write)
 *
 * Each fallback must discard replay, rebuild once, strictly increment
 * fallbackRebuilds/discards, and never apply a partial incremental delta.
 * Static guards require the extraction to live in
 * internal/vector-hydration-seam.ts, be imported by engine.ts, never import
 * CortexEngine, and never be re-exported from packages/core/src/index.ts.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';

import {
  CortexEngine,
  WriteGateway,
  generateKeypair,
  openDatabase,
  type DatabaseHandle,
  type Embedder,
} from '../src/index.ts';
import {
  float32ToBytes,
  int8ToBytes,
  quantizeBinary,
  quantizeInt8,
  uint32ToBytes,
} from '../src/embedder.ts';

const NOW = 1_760_000_000_000;
const DIM = 8;
const SCOPE = 'scope:p113-25-vector-hydration-seam';
const EMBEDDER_ID = 'embed:p113-25@8';
const WRITER_ID = 'writer:p113-25-external';

const BASE_VECTOR = new Float32Array([1, 0, 0, 0, 0, 0, 0, 0]);

const dirs: string[] = [];
const engines: CortexEngine[] = [];
const handles: DatabaseHandle[] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      // already closed
    }
  }
  for (const db of handles.splice(0)) {
    try {
      db.close();
    } catch {
      // already closed
    }
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function vectorOf(slot: number): Float32Array {
  const vector = new Float32Array(DIM);
  vector[((slot % DIM) + DIM) % DIM] = 1;
  return vector;
}

function blobsFor(vector: Float32Array) {
  return {
    binary: uint32ToBytes(quantizeBinary(vector)),
    int8: int8ToBytes(quantizeInt8(vector)),
    float: float32ToBytes(vector),
  };
}

function vectorInput(ownerId: string, slot: number) {
  const blobs = blobsFor(vectorOf(slot));
  return {
    ownerType: 'evidence' as const,
    ownerId,
    scopeId: SCOPE,
    embedderId: EMBEDDER_ID,
    dim: DIM,
    binary: blobs.binary,
    int8: blobs.int8,
    float: blobs.float,
  };
}

function makeEmbedder(): Embedder {
  return {
    id: EMBEDDER_ID,
    dim: DIM,
    async embed() {
      return new Float32Array(BASE_VECTOR);
    },
    async embedBatch(texts: string[]) {
      return texts.map(() => new Float32Array(BASE_VECTOR));
    },
  };
}

type HydrationProbe = {
  ensureVectorIndexScopeHydrated(scopeId: string): Promise<boolean>;
};

async function ensureHydrated(engine: CortexEngine, scopeId = SCOPE): Promise<void> {
  const outcome = await (
    engine as unknown as HydrationProbe
  ).ensureVectorIndexScopeHydrated(scopeId);
  expect(outcome).toBe(true);
}

function openFixtureDb(dbPath: string): DatabaseHandle {
  const db = openDatabase(dbPath);
  handles.push(db);
  return db;
}

function openSecondGateway(db: DatabaseHandle): WriteGateway {
  const gateway = new WriteGateway({ db, now: () => NOW, writerId: WRITER_ID });
  gateway.initSchema();
  return gateway;
}

function logHeadAndCount(
  db: DatabaseHandle,
  scopeId = SCOPE,
): { count: number; maxSeq: number; seqs: number[] } {
  const countRow = db
    .prepare('SELECT COUNT(*) AS n FROM vector_change_log WHERE scope_id = ?')
    .get<{ n: number }>(scopeId);
  const rows = db
    .prepare(
      `SELECT seq FROM vector_change_log
        WHERE scope_id = ? AND index_gen = 1
        ORDER BY seq ASC`,
    )
    .all<{ seq: number | bigint }>(scopeId);
  const seqs = rows.map((row) => Number(row.seq));
  return {
    count: Number(countRow?.n ?? 0),
    maxSeq: seqs.length > 0 ? Math.max(...seqs) : 0,
    seqs,
  };
}

interface WarmFixture {
  dbPath: string;
  engine: CortexEngine;
  seedId: string;
}

async function createWarmFixture(label: string): Promise<WarmFixture> {
  const dir = mkdtempSync(join(tmpdir(), `cortex-p113-25-${label}-`));
  dirs.push(dir);
  const dbPath = join(dir, 'cortex.db');
  const engine = new CortexEngine({ dbPath, embedder: makeEmbedder(), now: () => NOW });
  engines.push(engine);
  const signer = generateKeypair(`human:p113-25-${label}`, 'human');
  engine.registerPrincipal(signer);
  engine.createScope({ id: SCOPE, name: SCOPE, kind: 'private' }, signer);
  const seed = await engine.recordEvidence(
    {
      scopeId: SCOPE,
      content: `p113-25 ${label} seed evidence`,
      sourceClass: 'test',
      sourceUri: `test://p113-25/${label}/seed`,
      assertedBy: signer.principalId,
    },
    signer,
  );
  await ensureHydrated(engine);
  const seededStats = engine.getVectorReplayStats();
  expect(seededStats.fallbackRebuilds).toBe(0);
  expect(seededStats.discards).toBe(0);
  expect(seededStats.incrementalReplays).toBe(0);
  const log = logHeadAndCount(engine.db);
  expect(log.count).toBe(1);
  expect(log.maxSeq).toBe(1);
  expect(seededStats.lastAppliedSeq).toBe(1);
  return { dbPath, engine, seedId: seed.id };
}

describe('p113-25 vector hydration seam negative controls', () => {
  test('counterexample 1: deleted change-log seq gap forces gap_pruned fallback with no partial delta', async () => {
    const fixture = await createWarmFixture('seq-gap');
    const raw = openFixtureDb(fixture.dbPath);
    const gateway = openSecondGateway(raw);

    // Governed writes keep the coverage marker valid while advancing the
    // durable log to seq 2 and seq 3. The warm engine cursor stays at seq 1.
    gateway.insertVector(vectorInput(fixture.seedId, 1));
    gateway.insertVector(vectorInput(fixture.seedId, 2));
    raw
      .prepare(
        'DELETE FROM vector_change_log WHERE scope_id = ? AND index_gen = 1 AND seq = 2',
      )
      .run(SCOPE);

    const before = fixture.engine.getVectorReplayStats();
    const log = logHeadAndCount(fixture.engine.db);
    expect(log.seqs).toEqual([1, 3]);
    expect(log.maxSeq - (before.lastAppliedSeq ?? 0)).toBe(2);
    expect(before.fallbackRebuilds).toBe(0);
    expect(before.incrementalReplays).toBe(0);

    await ensureHydrated(fixture.engine);

    const after = fixture.engine.getVectorReplayStats();
    const fallbackEvents = after.discards - before.discards;
    expect(fallbackEvents).toBe(1);
    expect(after.lastFallbackReason).toBe('gap_pruned');
    expect(after.fullReloads).toBe(before.fullReloads + 1);
    expect(after.incrementalReplays).toBe(before.incrementalReplays);
    expect(after.replayRowsApplied).toBe(before.replayRowsApplied);
    expect(after.lastAppliedSeq).toBe(3);
    expect(after.fallbackRebuilds).not.toBe(0);
    expect(after.fallbackRebuilds).toBeGreaterThan(before.fallbackRebuilds);
    expect(after.fallbackRebuilds - before.fallbackRebuilds).toBe(fallbackEvents);
    expect(fixture.engine.vectorIndex.has(fixture.seedId)).toBe(true);

    // Matched recovery: a contiguous governed delta after the gap replays.
    gateway.insertVector(vectorInput(fixture.seedId, 3));
    await ensureHydrated(fixture.engine);
    const recovered = fixture.engine.getVectorReplayStats();
    expect(recovered.incrementalReplays).toBe(after.incrementalReplays + 1);
    expect(recovered.discards).toBe(after.discards);
    expect(recovered.fallbackRebuilds).toBe(after.fallbackRebuilds);
    expect(recovered.lastAppliedSeq).toBe(4);
  });

  test('counterexample 2: >512 committed rows force delta_exceeds_max_rows fallback with no partial delta', async () => {
    const fixture = await createWarmFixture('over-512');
    const raw = openFixtureDb(fixture.dbPath);
    const nextBlobs = blobsFor(vectorOf(1));

    raw.transaction(() => {
      raw
        .prepare(
          `UPDATE vectors
              SET binary = ?, int8 = ?, float = ?
            WHERE owner_id = ? AND scope_id = ?`,
        )
        .run(
          nextBlobs.binary,
          nextBlobs.int8,
          nextBlobs.float,
          fixture.seedId,
          SCOPE,
        );
      const insertLog = raw.prepare(
        `INSERT INTO vector_change_log
           (scope_id, index_gen, gen, seq, embedder_id, dim, writer_id, op,
            target_id, owner_id, target_kind, coverage, created_at)
         VALUES (?, 1, 1, ?, ?, ?, ?, 'upsert', ?, ?, 'evidence', 'row', ?)`,
      );
      for (let seq = 2; seq <= 514; seq += 1) {
        insertLog.run(
          SCOPE,
          seq,
          EMBEDDER_ID,
          DIM,
          'raw:p113-25-over-512',
          fixture.seedId,
          fixture.seedId,
          NOW,
        );
      }
    });

    const before = fixture.engine.getVectorReplayStats();
    const log = logHeadAndCount(fixture.engine.db);
    expect(log.count).toBeGreaterThan(512);
    expect(log.maxSeq).toBe(514);
    expect(log.maxSeq - (before.lastAppliedSeq ?? 0)).toBe(513);
    expect(before.fallbackRebuilds).toBe(0);
    expect(before.incrementalReplays).toBe(0);

    await ensureHydrated(fixture.engine);

    const after = fixture.engine.getVectorReplayStats();
    const fallbackEvents = after.discards - before.discards;
    expect(fallbackEvents).toBe(1);
    expect(after.lastFallbackReason).toBe('delta_exceeds_max_rows');
    expect(after.fullReloads).toBe(before.fullReloads + 1);
    expect(after.incrementalReplays).toBe(before.incrementalReplays);
    expect(after.replayRowsApplied).toBe(before.replayRowsApplied);
    expect(after.lastAppliedSeq).toBe(514);
    expect(after.fallbackRebuilds).not.toBe(0);
    expect(after.fallbackRebuilds).toBeGreaterThan(before.fallbackRebuilds);
    expect(after.fallbackRebuilds - before.fallbackRebuilds).toBe(fallbackEvents);
    expect(fixture.engine.vectorIndex.has(fixture.seedId)).toBe(true);

    // Matched recovery: the next small governed delta replays incrementally.
    const secondGateway = openSecondGateway(openFixtureDb(fixture.dbPath));
    secondGateway.insertVector(vectorInput(fixture.seedId, 2));
    await ensureHydrated(fixture.engine);
    const recovered = fixture.engine.getVectorReplayStats();
    expect(recovered.incrementalReplays).toBe(after.incrementalReplays + 1);
    expect(recovered.discards).toBe(after.discards);
    expect(recovered.fallbackRebuilds).toBe(after.fallbackRebuilds);
    expect(recovered.lastAppliedSeq).toBe(515);
  });

  test('counterexample 3: epoch/marker mismatch over a contiguous delta forces raw_write fallback', async () => {
    const fixture = await createWarmFixture('epoch-mismatch');
    const raw = openFixtureDb(fixture.dbPath);
    const gateway = openSecondGateway(raw);

    // First a valid governed delta at seq 2: contiguous and marker-valid.
    gateway.insertVector(vectorInput(fixture.seedId, 1));
    // Then an out-of-band raw write bumps the vectors scope epoch without a
    // change-log row and leaves the coverage marker epochs stale.
    const outOfBand = blobsFor(vectorOf(3));
    raw
      .prepare(
        `UPDATE vectors
            SET binary = ?, int8 = ?, float = ?
          WHERE owner_id = ? AND scope_id = ?`,
      )
      .run(
        outOfBand.binary,
        outOfBand.int8,
        outOfBand.float,
        fixture.seedId,
        SCOPE,
      );

    const before = fixture.engine.getVectorReplayStats();
    const log = logHeadAndCount(fixture.engine.db);
    expect(log.count).toBe(2);
    expect(log.maxSeq).toBe(2);
    expect(log.maxSeq - (before.lastAppliedSeq ?? 0)).toBe(1);
    expect(before.fallbackRebuilds).toBe(0);
    expect(before.incrementalReplays).toBe(0);

    await ensureHydrated(fixture.engine);

    const after = fixture.engine.getVectorReplayStats();
    const fallbackEvents = after.discards - before.discards;
    expect(fallbackEvents).toBe(1);
    expect(after.lastFallbackReason).toBe('raw_write');
    expect(after.fullReloads).toBe(before.fullReloads + 1);
    expect(after.incrementalReplays).toBe(before.incrementalReplays);
    expect(after.replayRowsApplied).toBe(before.replayRowsApplied);
    expect(after.lastAppliedSeq).toBe(2);
    expect(after.fallbackRebuilds).not.toBe(0);
    expect(after.fallbackRebuilds).toBeGreaterThan(before.fallbackRebuilds);
    expect(after.fallbackRebuilds - before.fallbackRebuilds).toBe(fallbackEvents);
    expect(fixture.engine.vectorIndex.has(fixture.seedId)).toBe(true);

    // Matched recovery: a governed delta after the epoch repair replays.
    gateway.insertVector(vectorInput(fixture.seedId, 2));
    await ensureHydrated(fixture.engine);
    const recovered = fixture.engine.getVectorReplayStats();
    expect(recovered.incrementalReplays).toBe(after.incrementalReplays + 1);
    expect(recovered.discards).toBe(after.discards);
    expect(recovered.fallbackRebuilds).toBe(after.fallbackRebuilds);
    expect(recovered.lastAppliedSeq).toBe(3);
  });

  test('matched recovery control: small contiguous governed delta replays with zero fallbackRebuilds', async () => {
    const fixture = await createWarmFixture('matched-recovery');
    const raw = openFixtureDb(fixture.dbPath);
    const gateway = openSecondGateway(raw);

    const before = fixture.engine.getVectorReplayStats();
    expect(before.fallbackRebuilds).toBe(0);
    expect(before.discards).toBe(0);
    expect(before.incrementalReplays).toBe(0);
    expect(before.lastFallbackReason).toBeNull();

    gateway.insertVector(vectorInput(fixture.seedId, 1));
    await ensureHydrated(fixture.engine);

    const after = fixture.engine.getVectorReplayStats();
    expect(after.incrementalReplays).toBe(1);
    expect(after.replayAttempts).toBe(1);
    expect(after.replayRowsRead).toBe(1);
    expect(after.replayRowsApplied).toBe(1);
    expect(after.lastAppliedSeq).toBe(2);
    expect(after.fallbackRebuilds).toBe(0);
    expect(after.discards).toBe(0);
    expect(after.lastFallbackReason).toBeNull();
    expect(fixture.engine.vectorIndex.has(fixture.seedId)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Static seam ownership detectors
// ---------------------------------------------------------------------------

interface SeamViolation {
  kind: string;
  statement: string;
}

const CORE_SRC = resolve(import.meta.dir, '../src');

function stripComments(source: string): string {
  let out = '';
  let index = 0;
  let state: 'code' | 'single' | 'double' | 'template' | 'line' | 'block' = 'code';
  while (index < source.length) {
    const ch = source[index]!;
    const next = source[index + 1];
    if (state === 'code') {
      if (ch === '/' && next === '/') {
        state = 'line';
        out += '  ';
        index += 2;
        continue;
      }
      if (ch === '/' && next === '*') {
        state = 'block';
        out += '  ';
        index += 2;
        continue;
      }
      if (ch === "'") state = 'single';
      else if (ch.charCodeAt(0) === 34) state = 'double';
      else if (ch === '`') state = 'template';
      out += ch;
      index += 1;
      continue;
    }
    if (state === 'line') {
      if (ch === '\n') {
        state = 'code';
        out += '\n';
      } else {
        out += ' ';
      }
      index += 1;
      continue;
    }
    if (state === 'block') {
      if (ch === '*' && next === '/') {
        state = 'code';
        out += '  ';
        index += 2;
        continue;
      }
      out += ch === '\n' ? '\n' : ' ';
      index += 1;
      continue;
    }
    if (ch.charCodeAt(0) === 92) {
      out += ch + (next ?? '');
      index += 2;
      continue;
    }
    const closes =
      (state === 'single' && ch === "'") ||
      (state === 'double' && ch.charCodeAt(0) === 34) ||
      (state === 'template' && ch === '`');
    if (closes) state = 'code';
    out += ch;
    index += 1;
  }
  return out;
}

function splitModuleStatements(stripped: string): string[] {
  const statements: string[] = [];
  let start = 0;
  for (let index = 0; index < stripped.length; index += 1) {
    if (stripped[index] !== ';') continue;
    const text = stripped.slice(start, index + 1).trim();
    if (text.length > 0) statements.push(text);
    start = index + 1;
  }
  const tail = stripped.slice(start).trim();
  if (tail.length > 0) statements.push(tail);
  return statements;
}

function hasSeamSpecifier(statement: string): boolean {
  return /['"][^'"]*vector-hydration-seam[^'"]*['"]/u.test(statement);
}

function importedNamesFromStatement(statement: string): string[] {
  const names: string[] = [];
  const braces = /\{([\s\S]*?)\}/u.exec(statement);
  if (braces !== null) {
    for (const raw of braces[1]!.split(',')) {
      const parts = raw.trim().replace(/^type\s+/u, '').split(/\s+as\s+/u);
      const cleaned = (parts.length > 1 ? parts[1] : parts[0])?.trim();
      if (cleaned !== undefined && /^[A-Za-z_$][\w$]*$/u.test(cleaned)) {
        names.push(cleaned);
      }
    }
  }
  const header = statement.replace(/^\s*import\s+/u, '').split(/\bfrom\b/u)[0] ?? '';
  const namespace = /\*\s+as\s+([A-Za-z_$][\w$]*)/u.exec(header);
  if (namespace !== null) names.push(namespace[1]!);
  const defaultMatch = /^(?:type\s+)?([A-Za-z_$][\w$]*)\s*(?:,|$)/u.exec(header.trim());
  if (defaultMatch !== null && defaultMatch[1] !== 'type') names.push(defaultMatch[1]!);
  return names;
}

function exportedNamesFromStatement(statement: string): string[] {
  const names: string[] = [];
  const braces = /\bexport\s*\{([\s\S]*?)\}/u.exec(statement);
  if (braces === null) return names;
  for (const raw of braces[1]!.split(',')) {
    const cleaned = raw.trim().replace(/^type\s+/u, '').split(/\s+as\s+/u)[0];
    if (cleaned !== undefined && /^[A-Za-z_$][\w$]*$/u.test(cleaned)) {
      names.push(cleaned);
    }
  }
  return names;
}

function findSeamExports(source: string): SeamViolation[] {
  const stripped = stripComments(source);
  const statements = splitModuleStatements(stripped);
  const importedSymbols = new Set<string>();
  const violations: SeamViolation[] = [];
  for (const statement of statements) {
    if (!hasSeamSpecifier(statement)) continue;
    if (/\bexport\b/u.test(statement)) {
      violations.push({ kind: 'direct-export', statement });
    }
    if (/\bimport\b/u.test(statement)) {
      for (const name of importedNamesFromStatement(statement)) {
        importedSymbols.add(name);
      }
    }
  }
  if (importedSymbols.size > 0) {
    for (const statement of statements) {
      if (hasSeamSpecifier(statement)) continue;
      if (!/\bexport\s*\{/u.test(statement)) continue;
      for (const name of exportedNamesFromStatement(statement)) {
        if (importedSymbols.has(name)) {
          violations.push({ kind: 'indirect-export', statement });
        }
      }
    }
  }
  return violations;
}

function importsVectorHydrationSeam(source: string): boolean {
  return splitModuleStatements(stripComments(source)).some(
    (statement) => hasSeamSpecifier(statement) && /\bimport\b/u.test(statement),
  );
}

function findCortexEngineImports(source: string): SeamViolation[] {
  const stripped = stripComments(source);
  const violations: SeamViolation[] = [];
  for (const statement of splitModuleStatements(stripped)) {
    if (!/\bimport\b/u.test(statement)) continue;
    const symbol = /\bCortexEngine[A-Za-z0-9_$]*\b/u.exec(statement);
    const specifier = /(?:from\s+)?['"]([^'"]+)['"]/u.exec(statement);
    const fromEngine =
      specifier !== null && /(?:^|\/)engine\.ts$/u.test(specifier[1] ?? '');
    if (symbol !== null || fromEngine) {
      violations.push({
        kind: symbol !== null ? 'cortex-engine-symbol' : 'engine-module',
        statement,
      });
    }
  }
  for (const match of stripped.matchAll(
    /\bimport\s*\(\s*['"]([^'"]*engine\.ts)['"]\s*\)/gu,
  )) {
    violations.push({ kind: 'dynamic-engine-import', statement: match[0] });
  }
  return violations;
}

function listTsFiles(root: string, current = root, out: string[] = []): string[] {
  for (const entry of readdirSync(current).sort()) {
    const full = join(current, entry);
    const stats = statSync(full);
    if (stats.isDirectory()) {
      listTsFiles(root, full, out);
      continue;
    }
    if (entry.endsWith('.ts')) out.push(full);
  }
  return out;
}

describe('p113-25 vector hydration seam static controls', () => {
  test('static detectors catch injected seam re-exports and CortexEngine imports', () => {
    expect(
      findSeamExports(`export * from './internal/vector-hydration-seam.ts';`).length,
    ).toBe(1);
    expect(
      findSeamExports(
        `export type { VectorHydrationSeam } from './internal/vector-hydration-seam.ts';`,
      ).length,
    ).toBe(1);
    expect(
      findSeamExports(
        `export { decideVectorLogReplay } from './internal/vector-hydration-seam.ts';`,
      ).length,
    ).toBe(1);
    expect(
      findSeamExports(`// export * from './internal/vector-hydration-seam.ts';`),
    ).toEqual([]);
    expect(findSeamExports(`export * from './engine.ts';`)).toEqual([]);
    const indirect = findSeamExports(
      `import { decideVectorLogReplay as decide } from './internal/vector-hydration-seam.ts'; export { decide };`,
    );
    expect(indirect.some((violation) => violation.kind === 'indirect-export')).toBe(
      true,
    );

    expect(
      findCortexEngineImports(`import { CortexEngine } from '../engine.ts';`).length,
    ).toBe(1);
    expect(
      findCortexEngineImports(`import type { CortexEngine } from '../engine.ts';`).length,
    ).toBe(1);
    expect(
      findCortexEngineImports(
        `import { type CortexEngine as Engine } from '../engine.ts';`,
      ).length,
    ).toBe(1);
    expect(
      findCortexEngineImports(`// import { CortexEngine } from '../engine.ts';`),
    ).toEqual([]);
    expect(
      findCortexEngineImports(
        `import type { VectorReplayReason } from '../p97-vector-delta.ts'; export function decideVectorLogReplay(input: { seq: number }) { return input.seq; }`,
      ),
    ).toEqual([]);
  });

  test('vector-hydration-seam stays internal, wired into engine, and never imports CortexEngine', () => {
    const seamFiles = listTsFiles(CORE_SRC).filter(
      (file) => basename(file) === 'vector-hydration-seam.ts',
    );
    expect(seamFiles.map((file) => relative(CORE_SRC, file))).toEqual([
      'internal/vector-hydration-seam.ts',
    ]);
    const seamPath = join(CORE_SRC, 'internal', 'vector-hydration-seam.ts');
    const seamSource = readFileSync(seamPath, 'utf8');
    expect(findCortexEngineImports(seamSource)).toEqual([]);
    const engineSource = readFileSync(join(CORE_SRC, 'engine.ts'), 'utf8');
    expect(importsVectorHydrationSeam(engineSource)).toBe(true);
    const indexSource = readFileSync(join(CORE_SRC, 'index.ts'), 'utf8');
    expect(findSeamExports(indexSource)).toEqual([]);
  });
});
