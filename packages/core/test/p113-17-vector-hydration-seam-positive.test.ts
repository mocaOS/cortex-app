/**
 * Wave 113 p113-17 positive control — internal vector hydration seam.
 *
 * Exercises packages/core/src/internal/vector-hydration-seam.ts directly
 * (bounded replay decision table + epoch coverage-marker validation) and
 * proves two live CortexEngine handles share the same behavior: bounded
 * 1/511/512 incremental change-log replay, fallback rebuilds for >512 rows,
 * sequence gaps and out-of-band raw writes, matching fallbackRebuilds and
 * fullReloads telemetry, and fail-closed slab-cap refusal.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CortexEngine,
  generateKeypair,
  type Embedder,
  type PrincipalKeypair,
} from '../src/index.ts';
import {
  float32ToBytes,
  int8ToBytes,
  quantizeBinary,
  quantizeInt8,
  uint32ToBytes,
} from '../src/embedder.ts';
import {
  VECTOR_HYDRATION_MAX_DELTA_ROWS,
  decideVectorLogReplay,
  vectorCoverageMarkerMatches,
} from '../src/internal/vector-hydration-seam.ts';
import * as publicSurface from '../src/index.ts';

const NOW = 1_781_000_000_000;
const DIM = 8;
const EMBEDDER_ID = 'test:p113-17-vector-hydration-seam@8';
const SLAB_REFUSAL_CAP_BYTES = 16;
const INCREMENTAL_BATCH_SIZES = [1, 511, 512] as const;
const OVERFLOW_WRITES = 513;

const engines: CortexEngine[] = [];
const tempDirs: string[] = [];

afterEach(() => {
  while (engines.length > 0) {
    try {
      engines.pop()?.close();
    } catch {
      /* already closed */
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* best-effort cleanup */
      }
    }
  }
});

function deterministicVector(text: string): Float32Array {
  const vector = new Float32Array(DIM);
  let hash = 2166136261 >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  let norm = 0;
  for (let i = 0; i < DIM; i += 1) {
    hash = (Math.imul(hash, 1103515245) + 12345) >>> 0;
    const value = (hash / 0xffffffff) * 2 - 1;
    vector[i] = value;
    norm += value * value;
  }
  const scale = norm > 0 ? 1 / Math.sqrt(norm) : 1;
  for (let i = 0; i < DIM; i += 1) vector[i] = (vector[i] as number) * scale;
  return vector;
}

function makeEmbedder(): Embedder {
  return {
    id: EMBEDDER_ID,
    dim: DIM,
    minCosine: 0,
    async embed(text: string) {
      return deterministicVector(text);
    },
    async embedBatch(texts: string[]) {
      return texts.map((text) => deterministicVector(text));
    },
  };
}

function openEngine(
  dbPath: string,
  embedder: Embedder,
  maxVectorSlabBytes?: number,
): CortexEngine {
  const engine = new CortexEngine({
    dbPath,
    embedder,
    now: () => NOW,
    ...(maxVectorSlabBytes !== undefined ? { maxVectorSlabBytes } : {}),
  });
  engines.push(engine);
  return engine;
}

interface HydrationInternals {
  ensureVectorIndexScopeHydrated(scopeId: string): Promise<boolean>;
}

async function ensureVectorIndexScopeHydrated(
  engine: CortexEngine,
  scopeId: string,
): Promise<boolean> {
  return (engine as unknown as HydrationInternals).ensureVectorIndexScopeHydrated(scopeId);
}

function vectorLogHeadSeq(engine: CortexEngine, scopeId: string): number {
  const row = engine.db
    .prepare(
      'SELECT MAX(seq) AS max_seq FROM vector_change_log WHERE scope_id = ?',
    )
    .get<{ max_seq: number | bigint | null }>(scopeId);
  return Number(row?.max_seq ?? 0);
}

async function writeEvidenceBatch(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  scopeId: string,
  label: string,
  count: number,
): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const record = await engine.recordEvidence(
      {
        scopeId,
        content: `p113-17 ${label} hydration passage ${String(i).padStart(4, '0')} unique ${label}`,
        sourceClass: 'test',
        sourceUri: `p113-17://${label}/${i}`,
        cryptoShred: false,
        recordedAt: NOW,
        retrievedAt: NOW,
      },
      signer,
    );
    ids.push(record.id);
  }
  return ids;
}

interface Fixture {
  dbPath: string;
  writer: CortexEngine;
  reader: CortexEngine;
  signer: PrincipalKeypair;
  scopeId: string;
  baselineId: string;
  baselineSeq: number;
}

async function createFixture(
  label: string,
  readerCapBytes?: number,
): Promise<Fixture> {
  const dir = mkdtempSync(join(tmpdir(), `cortex-p113-17-${label}-`));
  tempDirs.push(dir);
  const dbPath = join(dir, 'cortex.sqlite');
  const embedder = makeEmbedder();
  const writer = openEngine(dbPath, embedder);
  const signer = generateKeypair(`human:p113-17-${label}`, 'human');
  writer.registerPrincipal(signer);
  const scopeId = `scope:p113-17-${label}`;
  writer.createScope({ id: scopeId, name: scopeId, kind: 'private' }, signer);

  // Open the second handle before the baseline write so the cold baseline
  // hydration is a full load, not an incremental replay.
  const reader = openEngine(dbPath, embedder, readerCapBytes);

  const baseline = await writer.recordEvidence(
    {
      scopeId,
      content: `p113-17 ${label} seed baseline ledger entry for vector hydration seam`,
      sourceClass: 'test',
      sourceUri: `p113-17://${label}/seed`,
      cryptoShred: false,
      recordedAt: NOW,
      retrievedAt: NOW,
    },
    signer,
  );
  const baselineSeq = vectorLogHeadSeq(writer, scopeId);
  expect(baselineSeq).toBeGreaterThan(0);

  if (readerCapBytes === undefined) {
    expect(await ensureVectorIndexScopeHydrated(reader, scopeId)).toBe(true);
    const cold = reader.getVectorReplayStats();
    expect(cold.incrementalReplays).toBe(0);
    expect(cold.fullReloads).toBe(1);
    expect(cold.fallbackRebuilds).toBe(0);
    expect(cold.discards).toBe(0);
    expect(cold.lastFallbackReason).toBeNull();
    expect(reader.vectorIndex.has(baseline.id)).toBe(true);
  }

  return {
    dbPath,
    writer,
    reader,
    signer,
    scopeId,
    baselineId: baseline.id,
    baselineSeq,
  };
}

type CoverageTuple = { vectors: number; evidence: number; beliefs: number };
type MarkerLike = {
  generation: string;
  vectorsEpoch: number;
  evidenceEpoch: number;
  beliefsEpoch: number;
};
type CoverageLike = {
  epochsComplete: boolean;
  marker: MarkerLike | null;
  epochs: CoverageTuple;
};

function makeCoverage(
  markerGeneration = '1',
  epochs: CoverageTuple = { vectors: 3, evidence: 4, beliefs: 5 },
): CoverageLike {
  return {
    epochsComplete: true,
    marker: {
      generation: markerGeneration,
      vectorsEpoch: epochs.vectors,
      evidenceEpoch: epochs.evidence,
      beliefsEpoch: epochs.beliefs,
    },
    epochs: { ...epochs },
  };
}

function makeCursor(seq: number, epochs: CoverageTuple = { vectors: 3, evidence: 4, beliefs: 5 }) {
  return {
    indexGen: 1,
    seq,
    epoch: 'epoch:cursor',
    embedderId: EMBEDDER_ID,
    dim: DIM,
    coverage: 'row',
    vectorsEpoch: epochs.vectors,
    evidenceEpoch: epochs.evidence,
    beliefsEpoch: epochs.beliefs,
  };
}

function makeHead(seq: number, minSeq: number, indexGen = 1) {
  return {
    indexGen,
    seq,
    embedderId: EMBEDDER_ID,
    dim: DIM,
    coverage: 'row',
    minSeq,
  };
}

describe('vector-hydration-seam direct contract', () => {
  test('exports bounded 512-row decision helpers and coverage-marker predicate', () => {
    expect(VECTOR_HYDRATION_MAX_DELTA_ROWS).toBe(512);
    expect(typeof decideVectorLogReplay).toBe('function');
    expect(typeof vectorCoverageMarkerMatches).toBe('function');
  });

  test('coverage marker matches only complete markers with identical generation and epochs', () => {
    const epochs: CoverageTuple = { vectors: 7, evidence: 8, beliefs: 9 };
    const valid = makeCoverage('3', epochs);
    expect(vectorCoverageMarkerMatches(3, valid)).toBe(true);

    expect(
      vectorCoverageMarkerMatches(3, { ...valid, epochsComplete: false }),
    ).toBe(false);
    expect(vectorCoverageMarkerMatches(3, { ...valid, marker: null })).toBe(false);
    expect(
      vectorCoverageMarkerMatches(4, valid),
    ).toBe(false);
    expect(
      vectorCoverageMarkerMatches(3, {
        ...valid,
        marker: { ...(valid.marker as MarkerLike), generation: '2' },
      }),
    ).toBe(false);
    expect(
      vectorCoverageMarkerMatches(3, {
        ...valid,
        marker: { ...(valid.marker as MarkerLike), vectorsEpoch: 99 },
      }),
    ).toBe(false);
    expect(
      vectorCoverageMarkerMatches(3, {
        ...valid,
        marker: { ...(valid.marker as MarkerLike), evidenceEpoch: 99 },
      }),
    ).toBe(false);
    expect(
      vectorCoverageMarkerMatches(300, {
        ...valid,
        marker: { ...(valid.marker as MarkerLike), generation: '300' },
      }),
    ).toBe(true);
  });

  test('decideVectorLogReplay enforces bounded delta, gap, generation and raw-write rules', () => {
    const epochs: CoverageTuple = { vectors: 3, evidence: 4, beliefs: 5 };
    const validCoverage = makeCoverage('1', epochs);

    expect(
      decideVectorLogReplay({
        head: makeHead(12, 1),
        coverage: validCoverage,
      }),
    ).toMatchObject({ outcome: 'fallback', reason: 'initial_load' });

    expect(
      decideVectorLogReplay({
        head: null,
        cursor: makeCursor(10, epochs),
        coverage: validCoverage,
      }),
    ).toMatchObject({ outcome: 'fallback', reason: 'gap_pruned' });

    expect(
      decideVectorLogReplay({
        head: makeHead(15, 11, 2),
        cursor: makeCursor(10, epochs),
        coverage: makeCoverage('2', epochs),
      }),
    ).toMatchObject({ outcome: 'fallback', reason: 'generation_changed' });

    expect(
      decideVectorLogReplay({
        head: makeHead(9, 1),
        cursor: makeCursor(10, epochs),
        coverage: validCoverage,
      }),
    ).toMatchObject({ outcome: 'fallback', reason: 'sequence_regressed' });

    expect(
      decideVectorLogReplay({
        head: makeHead(10, 1),
        cursor: makeCursor(10, epochs),
        coverage: validCoverage,
      }),
    ).toMatchObject({ outcome: 'noop' });

    expect(
      decideVectorLogReplay({
        head: makeHead(10, 1),
        cursor: makeCursor(10, epochs),
        coverage: makeCoverage('1', { vectors: 31, evidence: 4, beliefs: 5 }),
      }),
    ).toMatchObject({ outcome: 'fallback', reason: 'raw_write' });

    const justFits = decideVectorLogReplay({
      head: makeHead(10 + VECTOR_HYDRATION_MAX_DELTA_ROWS, 10),
      cursor: makeCursor(10, epochs),
      coverage: validCoverage,
    });
    expect(justFits).toMatchObject({
      outcome: 'replay',
      reason: null,
      deltaRows: 512,
      rowsRejected: 0,
    });

    // Parent predicate: minSeq <= cursor.seq replays cleanly for 1..512.
    for (const delta of [1, 511, 512]) {
      const replay = decideVectorLogReplay({
        head: makeHead(10 + delta, 10),
        cursor: makeCursor(10, epochs),
        coverage: validCoverage,
      });
      expect(replay).toMatchObject({
        outcome: 'replay',
        reason: null,
        deltaRows: delta,
        rowsRejected: 0,
      });
    }

    // Parent predicate: minSeq === cursor.seq + 1 with delta < 512 is a gap.
    for (const delta of [1, 511]) {
      const gap = decideVectorLogReplay({
        head: makeHead(10 + delta, 11),
        cursor: makeCursor(10, epochs),
        coverage: validCoverage,
      });
      expect(gap).toMatchObject({
        outcome: 'fallback',
        reason: 'gap_pruned',
        rowsRejected: delta,
      });
    }

    // At delta === 512 the first gap predicate is skipped, and the second
    // check (minSeq > cursor.seq + 1) also passes for minSeq = 11.
    const boundaryGap = decideVectorLogReplay({
      head: makeHead(10 + VECTOR_HYDRATION_MAX_DELTA_ROWS, 11),
      cursor: makeCursor(10, epochs),
      coverage: validCoverage,
    });
    expect(boundaryGap).toMatchObject({
      outcome: 'replay',
      reason: null,
      deltaRows: 512,
      rowsRejected: 0,
    });

    const over = decideVectorLogReplay({
      head: makeHead(10 + OVERFLOW_WRITES, 11),
      cursor: makeCursor(10, epochs),
      coverage: validCoverage,
    });
    expect(over).toMatchObject({
      outcome: 'fallback',
      reason: 'delta_exceeds_max_rows',
      rowsRejected: OVERFLOW_WRITES,
    });

    const pruned = decideVectorLogReplay({
      head: makeHead(15, 12),
      cursor: makeCursor(10, epochs),
      coverage: validCoverage,
    });
    expect(pruned).toMatchObject({
      outcome: 'fallback',
      reason: 'gap_pruned',
      rowsRejected: 5,
    });

    const raw = decideVectorLogReplay({
      head: makeHead(15, 10),
      cursor: makeCursor(10, epochs),
      coverage: makeCoverage('9', epochs),
    });
    expect(raw).toMatchObject({
      outcome: 'fallback',
      reason: 'raw_write',
      rowsRejected: 5,
    });

    const incompleteCoverage = decideVectorLogReplay({
      head: makeHead(15, 10),
      cursor: makeCursor(10, epochs),
      coverage: { ...validCoverage, epochsComplete: false },
    });
    expect(incompleteCoverage).toMatchObject({
      outcome: 'fallback',
      reason: 'raw_write',
      rowsRejected: 5,
    });
  });
});

describe('p113-17 vector hydration seam through live engine handles', () => {
  test('1, 511 and 512 committed deltas replay incrementally without fallback rebuilds', async () => {
    const fixture = await createFixture('incremental');
    const { reader, writer, signer, scopeId } = fixture;
    const initial = reader.getVectorReplayStats();
    expect(initial.fallbackRebuilds).toBe(0);
    expect(initial.fullReloads).toBe(1);

    let expectedRows = 1;
    let expectedSeq = fixture.baselineSeq;

    for (let batchIndex = 0; batchIndex < INCREMENTAL_BATCH_SIZES.length; batchIndex += 1) {
      const size = INCREMENTAL_BATCH_SIZES[batchIndex] as number;
      const ids = await writeEvidenceBatch(
        writer,
        signer,
        scopeId,
        `incremental-b${batchIndex}`,
        size,
      );
      const before = reader.getVectorReplayStats();
      expect(await ensureVectorIndexScopeHydrated(reader, scopeId)).toBe(true);
      const after = reader.getVectorReplayStats();

      expect(after.incrementalReplays - before.incrementalReplays).toBe(1);
      expect(after.replayAttempts - before.replayAttempts).toBe(1);
      expect(after.replayRowsRead - before.replayRowsRead).toBe(size);
      expect(after.replayRowsApplied - before.replayRowsApplied).toBe(size);
      expect(after.replayRowsRejected).toBe(before.replayRowsRejected);
      expect(after.fullReloads).toBe(before.fullReloads);
      expect(after.fallbackRebuilds).toBe(0);
      expect(after.discards).toBe(before.discards);
      expect(after.lastFallbackReason).toBeNull();

      expectedRows += size;
      expectedSeq += size;
      expect(after.lastAppliedSeq).toBe(expectedSeq);
      expect(after.lastObservedSeq).toBe(expectedSeq);
      expect(reader.vectorIndex.size(scopeId)).toBe(expectedRows);
      const lastId = ids[ids.length - 1];
      expect(lastId).toBeDefined();
      if (lastId !== undefined) expect(reader.vectorIndex.has(lastId)).toBe(true);
    }

    const final = reader.getVectorReplayStats();
    expect(final.incrementalReplays).toBe(INCREMENTAL_BATCH_SIZES.length);
    expect(final.replayRowsRead).toBe(1024);
    expect(final.replayRowsApplied).toBe(1024);
    expect(final.replayRowsRejected).toBe(0);
    expect(final.fullReloads).toBe(1);
    expect(final.fallbackRebuilds).toBe(0);
    expect(final.discards).toBe(0);
    expect(final.lastFallbackReason).toBeNull();
  }, 60_000);

  test('513 committed writes overflow the 512-row window and force a fallback rebuild', async () => {
    const fixture = await createFixture('overflow');
    const { reader, writer, signer, scopeId } = fixture;
    const before = reader.getVectorReplayStats();

    const ids = await writeEvidenceBatch(writer, signer, scopeId, 'overflow', OVERFLOW_WRITES);
    const headSeq = vectorLogHeadSeq(writer, scopeId);
    const delta = headSeq - fixture.baselineSeq;
    expect(delta).toBe(OVERFLOW_WRITES);
    expect(delta).toBeGreaterThan(VECTOR_HYDRATION_MAX_DELTA_ROWS);

    expect(await ensureVectorIndexScopeHydrated(reader, scopeId)).toBe(true);
    const after = reader.getVectorReplayStats();

    expect(after.incrementalReplays).toBe(before.incrementalReplays);
    expect(after.fallbackRebuilds).toBe(before.fallbackRebuilds + 1);
    expect(after.fallbackRebuilds).toBeGreaterThan(0);
    expect(after.fullReloads).toBe(before.fullReloads + 1);
    expect(after.fullReloads).toBeGreaterThan(1);
    expect(after.discards).toBe(before.discards + 1);
    expect(after.replayAttempts).toBe(before.replayAttempts + 1);
    expect(after.replayRowsRejected - before.replayRowsRejected).toBe(delta);
    expect(after.lastFallbackReason).toBe('delta_exceeds_max_rows');
    expect(after.lastAppliedSeq).toBe(headSeq);
    expect(reader.vectorIndex.size(scopeId)).toBe(1 + OVERFLOW_WRITES);
    const lastId = ids[ids.length - 1];
    expect(lastId).toBeDefined();
    if (lastId !== undefined) expect(reader.vectorIndex.has(lastId)).toBe(true);
  }, 60_000);

  test('a sequence gap in vector_change_log forces a fallback rebuild', async () => {
    const fixture = await createFixture('gap');
    const { reader, writer, signer, scopeId } = fixture;
    const before = reader.getVectorReplayStats();

    const ids = await writeEvidenceBatch(writer, signer, scopeId, 'gap', 3);
    const headSeq = vectorLogHeadSeq(writer, scopeId);
    expect(headSeq).toBe(fixture.baselineSeq + 3);

    writer.db
      .prepare('DELETE FROM vector_change_log WHERE scope_id = ? AND seq = ?')
      .run(scopeId, fixture.baselineSeq + 1);

    expect(await ensureVectorIndexScopeHydrated(reader, scopeId)).toBe(true);
    const after = reader.getVectorReplayStats();

    expect(after.incrementalReplays).toBe(before.incrementalReplays);
    expect(after.fallbackRebuilds).toBe(before.fallbackRebuilds + 1);
    expect(after.fullReloads).toBe(before.fullReloads + 1);
    expect(after.discards).toBe(before.discards + 1);
    expect(after.replayAttempts).toBe(before.replayAttempts + 1);
    expect(after.replayRowsRejected - before.replayRowsRejected).toBe(3);
    expect(after.lastFallbackReason).toBe('gap_pruned');
    expect(after.lastAppliedSeq).toBe(headSeq);
    expect(reader.vectorIndex.size(scopeId)).toBe(1 + 3);
    const lastId = ids[ids.length - 1];
    expect(lastId).toBeDefined();
    if (lastId !== undefined) expect(reader.vectorIndex.has(lastId)).toBe(true);
  }, 30_000);

  test('a raw SQLite vector/evidence write without a log row forces a fallback rebuild', async () => {
    const fixture = await createFixture('raw');
    const { reader, writer, signer, scopeId } = fixture;
    const before = reader.getVectorReplayStats();

    const rawId = 'ev_p113_17_raw_sqlite_write';
    const rawContent = 'p113-17 raw sqlite write bypasses vector_change_log';
    const vector = deterministicVector(rawContent);
    const blobs = {
      binary: uint32ToBytes(quantizeBinary(vector)),
      int8: int8ToBytes(quantizeInt8(vector)),
      float: float32ToBytes(vector),
    };
    const nextSeqRow = writer.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM evidence WHERE scope_id = ?')
      .get<{ max_seq: number | bigint }>(scopeId);
    const nextEvidenceSeq = Number(nextSeqRow?.max_seq ?? 0) + 1;

    writer.db
      .prepare(
        `INSERT INTO evidence
          (id, scope_id, content, content_hash, source_uri, source_class,
           recorded_by, asserted_by, retrieved_at, recorded_at, status,
           integrity, embedder_id, dim, crypto_shred, signature, seq)
         VALUES
          (?, ?, ?, ?, ?, 'seed', ?, ?, ?, ?, 'active',
           'verified_internal', ?, ?, 0, 'sig', ?)`,
      )
      .run(
        rawId,
        scopeId,
        rawContent,
        `hash_${rawId}`,
        `p113-17://raw/${rawId}`,
        signer.principalId,
        signer.principalId,
        NOW,
        NOW,
        EMBEDDER_ID,
        DIM,
        nextEvidenceSeq,
      );
    writer.db
      .prepare(
        `INSERT INTO vectors
          (owner_id, owner_type, scope_id, embedder_id, dim, binary, int8, float)
         VALUES (?, 'evidence', ?, ?, ?, ?, ?, ?)`,
      )
      .run(rawId, scopeId, EMBEDDER_ID, DIM, blobs.binary, blobs.int8, blobs.float);

    expect(vectorLogHeadSeq(writer, scopeId)).toBe(fixture.baselineSeq);

    expect(await ensureVectorIndexScopeHydrated(reader, scopeId)).toBe(true);
    const after = reader.getVectorReplayStats();

    expect(after.incrementalReplays).toBe(before.incrementalReplays);
    expect(after.fallbackRebuilds).toBe(before.fallbackRebuilds + 1);
    expect(after.fullReloads).toBe(before.fullReloads + 1);
    expect(after.discards).toBe(before.discards + 1);
    expect(after.replayAttempts).toBe(before.replayAttempts + 1);
    expect(after.lastFallbackReason).toBe('raw_write');
    expect(reader.vectorIndex.has(rawId)).toBe(true);
    expect(reader.vectorIndex.size(scopeId)).toBe(2);
  }, 30_000);

  test('tight slab cap refuses scope hydration fail-closed without exceeding the cap', async () => {
    const fixture = await createFixture('slab', SLAB_REFUSAL_CAP_BYTES);
    const { reader, scopeId, baselineId } = fixture;

    expect(await ensureVectorIndexScopeHydrated(reader, scopeId)).toBe(false);

    const stats = reader.vectorSlabStats();
    expect(stats.capBytes).toBe(SLAB_REFUSAL_CAP_BYTES);
    expect(stats.refusals).toBeGreaterThanOrEqual(1);
    expect(stats.refusedBytes).toBeGreaterThan(0);
    expect(stats.reservedBytes).toBe(0);
    expect(stats.peakReservedBytes).toBeLessThanOrEqual(SLAB_REFUSAL_CAP_BYTES);
    expect(reader.reservedSlabBytes).toBe(0);
    expect(reader.peakReservedSlabBytes).toBeLessThanOrEqual(SLAB_REFUSAL_CAP_BYTES);
    expect(reader.vectorIndex.has(baselineId)).toBe(false);
    expect(reader.vectorIndex.size(scopeId)).toBe(0);

    const replay = reader.getVectorReplayStats();
    expect(replay.fallbackRebuilds).toBe(0);
    expect(replay.fullReloads).toBe(0);

    // A repeat probe stays refused at the same epoch and never leaks a token.
    expect(await ensureVectorIndexScopeHydrated(reader, scopeId)).toBe(false);
    const repeated = reader.vectorSlabStats();
    expect(repeated.capBytes).toBe(SLAB_REFUSAL_CAP_BYTES);
    expect(repeated.reservedBytes).toBe(0);
    expect(repeated.peakReservedBytes).toBeLessThanOrEqual(SLAB_REFUSAL_CAP_BYTES);
  }, 30_000);
});

describe('vector hydration seam visibility', () => {
  test('seam has zero public re-export from packages/core/src/index.ts', () => {
    const seamRuntimeExports = [
      'VECTOR_HYDRATION_MAX_DELTA_ROWS',
      'decideVectorLogReplay',
      'vectorCoverageMarkerMatches',
    ];
    const publicKeys = new Set(Object.keys(publicSurface));
    for (const name of seamRuntimeExports) {
      expect(publicKeys.has(name)).toBe(false);
    }
    const indexSource = readFileSync(
      new URL('../src/index.ts', import.meta.url),
      'utf8',
    );
    expect(indexSource.includes('vector-hydration-seam')).toBe(false);
    expect(indexSource.includes('./internal/')).toBe(false);
  });
});
