import { afterEach, describe, expect, test } from 'bun:test';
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

const NOW = 1_780_000_000_000;
const DIM = 8;
const EMBEDDER_ID = 'test:p112-19-vector-telemetry@8';
const SEED_CONTENT = 'p112-19 seed baseline ledger entry for vector telemetry';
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
    hash = (Math.imul(hash, 1664525) + 1013904223) >>> 0;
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

function openEngine(dbPath: string, embedder: Embedder): CortexEngine {
  const engine = new CortexEngine({ dbPath, embedder, now: () => NOW });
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
        content: `p112-19 ${label} telemetry passage ${String(i).padStart(4, '0')} unique ${label}`,
        sourceClass: 'test',
        sourceUri: `p112-19://${label}/${i}`,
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

async function createFixture(label: string): Promise<Fixture> {
  const dir = mkdtempSync(join(tmpdir(), `cortex-p112-19-${label}-`));
  tempDirs.push(dir);
  const dbPath = join(dir, 'cortex.sqlite');
  const embedder = makeEmbedder();
  const writer = openEngine(dbPath, embedder);
  const signer = generateKeypair(`human:p112-19-${label}`, 'human');
  writer.registerPrincipal(signer);
  const scopeId = `scope:p112-19-${label}`;
  writer.createScope({ id: scopeId, name: scopeId, kind: 'private' }, signer);

  // Second handle opens before the baseline write so its first hydration is a
  // real cold full load (fullReloads +1, fallbackRebuilds +0).
  const reader = openEngine(dbPath, embedder);

  const baseline = await writer.recordEvidence(
    {
      scopeId,
      content: `${SEED_CONTENT} ${label}`,
      sourceClass: 'test',
      sourceUri: `p112-19://${label}/seed`,
      cryptoShred: false,
      recordedAt: NOW,
      retrievedAt: NOW,
    },
    signer,
  );
  const baselineSeq = vectorLogHeadSeq(writer, scopeId);
  expect(baselineSeq).toBeGreaterThan(0);

  expect(await ensureVectorIndexScopeHydrated(reader, scopeId)).toBe(true);
  const cold = reader.getVectorReplayStats();
  expect(cold.incrementalReplays).toBe(0);
  expect(cold.fullReloads).toBe(1);
  expect(cold.fallbackRebuilds).toBe(0);
  expect(cold.discards).toBe(0);
  expect(cold.replayAttempts).toBe(0);
  expect(cold.lastFallbackReason).toBeNull();
  expect(cold.scopes).toBeGreaterThanOrEqual(1);
  expect(reader.vectorIndex.has(baseline.id)).toBe(true);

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

describe('p112-19 vector replay telemetry positive', () => {
  test('incremental 1, 511 and 512 committed deltas replay via the vector log without fallback rebuilds', async () => {
    const fixture = await createFixture('incremental');
    const { reader, writer, signer, scopeId } = fixture;
    const initial = reader.getVectorReplayStats();
    expect(initial.fallbackRebuilds).toBe(0);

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
    expect(final.replayAttempts).toBe(INCREMENTAL_BATCH_SIZES.length);
    expect(final.replayRowsRead).toBe(1024);
    expect(final.replayRowsApplied).toBe(1024);
    expect(final.replayRowsRejected).toBe(0);
    expect(final.fullReloads).toBe(initial.fullReloads);
    expect(final.fallbackRebuilds).toBe(0);
    expect(final.discards).toBe(0);
    expect(final.lastFallbackReason).toBeNull();
  }, 60_000);

  test('513 committed writes overflow the 512-row window and increment fallbackRebuilds and fullReloads', async () => {
    const fixture = await createFixture('overflow');
    const { reader, writer, signer, scopeId } = fixture;
    const before = reader.getVectorReplayStats();

    const ids = await writeEvidenceBatch(writer, signer, scopeId, 'overflow', OVERFLOW_WRITES);
    const headSeq = vectorLogHeadSeq(writer, scopeId);
    const delta = headSeq - fixture.baselineSeq;
    expect(delta).toBe(OVERFLOW_WRITES);
    expect(delta).toBeGreaterThan(512);

    expect(await ensureVectorIndexScopeHydrated(reader, scopeId)).toBe(true);
    const after = reader.getVectorReplayStats();

    expect(after.incrementalReplays).toBe(before.incrementalReplays);
    expect(after.fallbackRebuilds).toBe(before.fallbackRebuilds + 1);
    expect(after.fallbackRebuilds).toBeGreaterThan(0);
    expect(after.fullReloads).toBe(before.fullReloads + 1);
    expect(after.fullReloads).toBeGreaterThan(0);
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

  test('a sequence gap in vector_change_log increments fallbackRebuilds and fullReloads', async () => {
    const fixture = await createFixture('gap');
    const { reader, writer, signer, scopeId } = fixture;
    const before = reader.getVectorReplayStats();

    const ids = await writeEvidenceBatch(writer, signer, scopeId, 'gap', 3);
    const headSeq = vectorLogHeadSeq(writer, scopeId);
    expect(headSeq).toBe(fixture.baselineSeq + 3);

    // Raw SQLite removal of the first new committed-log row leaves the head
    // sequence ahead of the cursor with a missing contiguous row (seq gap).
    writer.db
      .prepare('DELETE FROM vector_change_log WHERE scope_id = ? AND seq = ?')
      .run(scopeId, fixture.baselineSeq + 1);

    expect(await ensureVectorIndexScopeHydrated(reader, scopeId)).toBe(true);
    const after = reader.getVectorReplayStats();

    expect(after.incrementalReplays).toBe(before.incrementalReplays);
    expect(after.fallbackRebuilds).toBe(before.fallbackRebuilds + 1);
    expect(after.fallbackRebuilds).toBeGreaterThan(0);
    expect(after.fullReloads).toBe(before.fullReloads + 1);
    expect(after.fullReloads).toBeGreaterThan(0);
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

  test('a raw SQLite vector/evidence write without a log row increments fallbackRebuilds and fullReloads', async () => {
    const fixture = await createFixture('raw');
    const { reader, writer, signer, scopeId } = fixture;
    const before = reader.getVectorReplayStats();

    const rawId = 'ev_p112_19_raw_sqlite_write';
    const rawContent = 'p112-19 raw sqlite write bypasses vector_change_log';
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
        `p112-19://raw/${rawId}`,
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

    // No committed-log row was appended: the raw SQLite epochs moved while the
    // log head sequence stayed fixed.
    expect(vectorLogHeadSeq(writer, scopeId)).toBe(fixture.baselineSeq);

    expect(await ensureVectorIndexScopeHydrated(reader, scopeId)).toBe(true);
    const after = reader.getVectorReplayStats();

    expect(after.incrementalReplays).toBe(before.incrementalReplays);
    expect(after.fallbackRebuilds).toBe(before.fallbackRebuilds + 1);
    expect(after.fallbackRebuilds).toBeGreaterThan(0);
    expect(after.fullReloads).toBe(before.fullReloads + 1);
    expect(after.fullReloads).toBeGreaterThan(0);
    expect(after.discards).toBe(before.discards + 1);
    expect(after.replayAttempts).toBe(before.replayAttempts + 1);
    expect(after.lastFallbackReason).toBe('raw_write');
    expect(reader.vectorIndex.has(rawId)).toBe(true);
    expect(reader.vectorIndex.size(scopeId)).toBe(2);
  }, 30_000);
});
