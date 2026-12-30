/**
 * Wave 112 lane 3 negative controls: vector replay / fallback telemetry.
 *
 * The engine advertises `fallbackRebuilds` as the count of vector replay
 * fallback rebuilds. These independent controls force three fallback reasons
 * through real SQLite state with no module mocking:
 *   1. >512 committed change-log entries (delta_exceeds_max_rows)
 *   2. a deleted change-log sequence number (gap_pruned)
 *   3. an out-of-band raw SQLite vector write (raw_write)
 *
 * For every forced fallback event, `fallbackRebuilds` must not stay 0 and must
 * increment strictly (exactly once per event), matching the engine's separate
 * `discards` counter. The matched recovery controls prove a small contiguous
 * governed delta still replays incrementally without touching fallback counts.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  WriteGateway,
  generateKeypair,
  openDatabase,
  type DatabaseHandle,
  type Embedder,
} from "../src/index.ts";
import {
  float32ToBytes,
  int8ToBytes,
  quantizeBinary,
  quantizeInt8,
  uint32ToBytes,
} from "../src/embedder.ts";

const NOW = 1_760_000_000_000;
const DIM = 8;
const SCOPE = "scope:p112-27-vector-telemetry";
const EMBEDDER_ID = "embed:p112-27@8";
const WRITER_ID = "writer:p112-27-external";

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
    ownerType: "evidence" as const,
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
    .prepare("SELECT COUNT(*) AS n FROM vector_change_log WHERE scope_id = ?")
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
  const dir = mkdtempSync(join(tmpdir(), `cortex-p112-27-${label}-`));
  dirs.push(dir);
  const dbPath = join(dir, "cortex.db");
  const engine = new CortexEngine({ dbPath, embedder: makeEmbedder(), now: () => NOW });
  engines.push(engine);
  const signer = generateKeypair(`human:p112-27-${label}`, "human");
  engine.registerPrincipal(signer);
  engine.createScope({ id: SCOPE, name: SCOPE, kind: "private" }, signer);
  const seed = await engine.recordEvidence(
    {
      scopeId: SCOPE,
      content: `p112-27 ${label} seed evidence`,
      sourceClass: "test",
      sourceUri: `test://p112-27/${label}/seed`,
      assertedBy: signer.principalId,
    },
    signer,
  );
  await ensureHydrated(engine);
  const seededStats = engine.getVectorReplayStats();
  expect(seededStats.fallbackRebuilds).toBe(0);
  expect(seededStats.discards).toBe(0);
  const log = logHeadAndCount(engine.db);
  expect(log.count).toBe(1);
  expect(log.maxSeq).toBe(1);
  expect(seededStats.lastAppliedSeq).toBe(1);
  return { dbPath, engine, seedId: seed.id };
}

describe("p112-27 vector replay telemetry negative controls", () => {
  test("counterexample 1: >512 change-log entries force fallback and increment fallbackRebuilds", async () => {
    const fixture = await createWarmFixture("over-512");
    const raw = openFixtureDb(fixture.dbPath);
    const nextVector = vectorOf(1);
    const nextBlobs = blobsFor(nextVector);

    raw.transaction(() => {
      // Out-of-band epoch bump plus >512 committed change-log rows.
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
          "raw:p112-27-over-512",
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

    await ensureHydrated(fixture.engine);

    const after = fixture.engine.getVectorReplayStats();
    const fallbackEvents = after.discards - before.discards;
    expect(fallbackEvents).toBe(1);
    expect(after.lastFallbackReason).toBe("delta_exceeds_max_rows");
    expect(after.fullReloads).toBe(before.fullReloads + 1);
    expect(after.incrementalReplays).toBe(before.incrementalReplays);
    expect(after.lastAppliedSeq).toBe(514);
    expect(after.fallbackRebuilds).not.toBe(0);
    expect(after.fallbackRebuilds).toBeGreaterThan(before.fallbackRebuilds);
    expect(after.fallbackRebuilds - before.fallbackRebuilds).toBe(fallbackEvents);
    expect(fixture.engine.vectorIndex.has(fixture.seedId)).toBe(true);

    // Matched recovery: the next small governed delta replays incrementally.
    const secondDb = openFixtureDb(fixture.dbPath);
    const secondGateway = openSecondGateway(secondDb);
    secondGateway.insertVector(vectorInput(fixture.seedId, 2));
    await ensureHydrated(fixture.engine);
    const recovered = fixture.engine.getVectorReplayStats();
    expect(recovered.incrementalReplays).toBe(after.incrementalReplays + 1);
    expect(recovered.discards).toBe(after.discards);
    expect(recovered.fallbackRebuilds).toBe(after.fallbackRebuilds);
    expect(recovered.lastAppliedSeq).toBe(515);
  });

  test("counterexample 2: deleted change-log seq gap forces fallback and increments fallbackRebuilds", async () => {
    const fixture = await createWarmFixture("seq-gap");
    const raw = openFixtureDb(fixture.dbPath);
    const gateway = openSecondGateway(raw);

    // Governed writes keep the coverage marker valid while advancing the
    // durable log to seq 2 and seq 3. The warm engine cursor stays at seq 1.
    gateway.insertVector(vectorInput(fixture.seedId, 1));
    gateway.insertVector(vectorInput(fixture.seedId, 2));
    raw
      .prepare(
        "DELETE FROM vector_change_log WHERE scope_id = ? AND index_gen = 1 AND seq = 2",
      )
      .run(SCOPE);

    const before = fixture.engine.getVectorReplayStats();
    const log = logHeadAndCount(fixture.engine.db);
    expect(log.seqs).toEqual([1, 3]);
    expect(log.maxSeq - (before.lastAppliedSeq ?? 0)).toBe(2);
    expect(before.fallbackRebuilds).toBe(0);

    await ensureHydrated(fixture.engine);

    const after = fixture.engine.getVectorReplayStats();
    const fallbackEvents = after.discards - before.discards;
    expect(fallbackEvents).toBe(1);
    expect(after.lastFallbackReason).toBe("gap_pruned");
    expect(after.fullReloads).toBe(before.fullReloads + 1);
    expect(after.incrementalReplays).toBe(before.incrementalReplays);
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

  test("counterexample 3: out-of-band raw vector write forces fallback and increments fallbackRebuilds", async () => {
    const fixture = await createWarmFixture("raw-write");
    const raw = openFixtureDb(fixture.dbPath);
    const next = blobsFor(vectorOf(3));

    // Direct SQLite write: bumps the vectors scope epoch but appends no
    // change-log row and leaves the coverage marker stale.
    raw
      .prepare(
        `UPDATE vectors
            SET binary = ?, int8 = ?, float = ?
          WHERE owner_id = ? AND scope_id = ?`,
      )
      .run(next.binary, next.int8, next.float, fixture.seedId, SCOPE);

    const before = fixture.engine.getVectorReplayStats();
    const log = logHeadAndCount(fixture.engine.db);
    expect(log.count).toBe(1);
    expect(log.maxSeq).toBe(1);
    expect(before.lastAppliedSeq).toBe(1);
    expect(before.fallbackRebuilds).toBe(0);

    await ensureHydrated(fixture.engine);

    const after = fixture.engine.getVectorReplayStats();
    const fallbackEvents = after.discards - before.discards;
    expect(fallbackEvents).toBe(1);
    expect(after.lastFallbackReason).toBe("raw_write");
    expect(after.fullReloads).toBe(before.fullReloads + 1);
    expect(after.incrementalReplays).toBe(before.incrementalReplays);
    expect(after.lastAppliedSeq).toBe(1);
    expect(after.fallbackRebuilds).not.toBe(0);
    expect(after.fallbackRebuilds).toBeGreaterThan(before.fallbackRebuilds);
    expect(after.fallbackRebuilds - before.fallbackRebuilds).toBe(fallbackEvents);
    expect(fixture.engine.vectorIndex.has(fixture.seedId)).toBe(true);

    // Matched recovery: a governed delta after the raw write replays.
    const gateway = openSecondGateway(openFixtureDb(fixture.dbPath));
    gateway.insertVector(vectorInput(fixture.seedId, 4));
    await ensureHydrated(fixture.engine);
    const recovered = fixture.engine.getVectorReplayStats();
    expect(recovered.incrementalReplays).toBe(after.incrementalReplays + 1);
    expect(recovered.discards).toBe(after.discards);
    expect(recovered.fallbackRebuilds).toBe(after.fallbackRebuilds);
    expect(recovered.lastAppliedSeq).toBe(2);
  });

  test("matched recovery control: small contiguous governed delta replays with zero fallbackRebuilds", async () => {
    const fixture = await createWarmFixture("matched-recovery");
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
