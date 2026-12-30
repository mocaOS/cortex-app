/** Wave 106 p106-25 — vector change log negative controls with matched recovery. */
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CortexEngine, generateKeypair, type Embedder } from "../src/index.ts";
import {
  WriteGateway,
  type VectorMutationEvent,
  type VectorMutationListener,
} from "../src/gateway.ts";
import { openDatabase, type DatabaseHandle } from "../src/sqlite.ts";
import { InMemoryVectorIndex } from "../src/vector-index.ts";

const NOW = 1_760_000_000_000;
const SCOPE = "scope:p106-25";
const LOG_TABLE = "vector_change_log";
const EMBEDDER_ID = "embed:p106-25@8";
const EMBEDDING = () => new Float32Array([1, 0, 0, 0, 0, 0, 0, 0]);

const dbs: DatabaseHandle[] = [];
const engines: CortexEngine[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) engine.close();
  for (const db of dbs.splice(0)) {
    try {
      db.close();
    } catch {
      /* already closed */
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function tableLikeExists(db: DatabaseHandle, name: string): boolean {
  const row = db
    .prepare(
      "SELECT 1 AS present FROM sqlite_master WHERE type IN ('table','view') AND name = ?",
    )
    .get<{ present: number }>(name);
  return row?.present === 1;
}

function allTableNames(db: DatabaseHandle): string[] {
  return db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all<{ name: string }>()
    .map((row) => row.name);
}

function countRows(db: DatabaseHandle, table: string): number {
  const row = db
    .prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(table)}`)
    .get<{ n: number }>();
  return Number(row?.n ?? 0);
}

/**
 * Full durable-state fingerprint across every user table/view. Used for the
 * reader guarantee: a read must not insert or update durable cursor rows in
 * any table (including any future cursor/position table).
 */
function databaseFingerprint(db: DatabaseHandle): string {
  const snapshot = allTableNames(db).map((name) => {
    const rows = db.prepare(`SELECT * FROM ${quoteIdent(name)}`).all();
    return [name, rows] as const;
  });
  return JSON.stringify(snapshot);
}

function cursorTableSnapshot(db: DatabaseHandle): Record<string, unknown[]> {
  const cursorLike = allTableNames(db).filter((name) =>
    /cursor|position|applied|observed|head|checkpoint/i.test(name),
  );
  const snapshot: Record<string, unknown[]> = {};
  for (const name of cursorLike) {
    snapshot[name] = db.prepare(`SELECT * FROM ${quoteIdent(name)}`).all();
  }
  return snapshot;
}

function vectorInput(ownerId: string) {
  return {
    ownerType: "evidence" as const,
    ownerId,
    scopeId: SCOPE,
    embedderId: EMBEDDER_ID,
    dim: 8,
    binary: new Uint8Array([1, 0, 0, 0]),
    int8: new Uint8Array(8),
    float: new Uint8Array(32),
  };
}

function eventOwners(events: readonly VectorMutationEvent[]): string[] {
  return events.map((event) => {
    if (event.kind === "upsert") return event.row.ownerId;
    if (event.kind === "remove") return event.ownerId;
    return "clear";
  });
}

function makeListenerSpy() {
  const state = {
    begins: 0,
    rollbacks: 0,
    commits: [] as VectorMutationEvent[][],
  };
  const listener: VectorMutationListener = {
    onBegin: () => {
      state.begins += 1;
    },
    onCommit: (events) => {
      state.commits.push([...events]);
    },
    onRollback: () => {
      state.rollbacks += 1;
    },
  };
  return { state, listener };
}

function gatewayFixture() {
  const db = openDatabase(":memory:");
  dbs.push(db);
  const vectorIndex = new InMemoryVectorIndex();
  const gateway = new WriteGateway({ db, now: () => NOW, vectorIndex });
  gateway.initSchema();
  gateway.insertScope({
    id: SCOPE,
    name: SCOPE,
    kind: "private",
    minDistinctPrincipals: 1,
    minDistinctEvidenceRoots: 1,
    requireHumanApproval: false,
    createdAt: NOW,
    createdBy: "human:p106-25",
  });
  const spy = makeListenerSpy();
  gateway.setVectorMutationListener(spy.listener);
  return { db, gateway, vectorIndex, spy };
}

const embedder: Embedder = {
  id: EMBEDDER_ID,
  dim: 8,
  async embed() {
    return EMBEDDING();
  },
  async embedBatch(texts: string[]) {
    return texts.map(() => EMBEDDING());
  },
};

describe("p106-25 counterexample 1: rolled-back transaction leaves no visible log or in-memory delta", () => {
  test("outer transaction rollback leaves zero rows in vector_change_log and zero in-memory effects", () => {
    const { db, gateway, vectorIndex, spy } = gatewayFixture();
    expect(tableLikeExists(db, LOG_TABLE)).toBe(true);
    expect(countRows(db, LOG_TABLE)).toBe(0);

    expect(() =>
      gateway.transaction(() => {
        gateway.insertVector(vectorInput("ev-rolled-back"));
        gateway.deleteVector("ev-rolled-back");
        throw new Error("forced rollback p106-25");
      }),
    ).toThrow("forced rollback p106-25");

    expect(countRows(db, LOG_TABLE)).toBe(0);
    const rolledBackVectors = db
      .prepare("SELECT owner_id FROM vectors WHERE owner_id = ?")
      .all<{ owner_id: string }>("ev-rolled-back");
    expect(rolledBackVectors).toEqual([]);
    expect(vectorIndex.has("ev-rolled-back")).toBe(false);
    expect(vectorIndex.size()).toBe(0);
    expect(spy.state.rollbacks).toBe(1);
    expect(spy.state.commits).toEqual([]);

    // Matched recovery control in the same flow: the next committed write
    // emits exactly its own event and one visible log row, proving rollback
    // dropped queued in-memory deltas instead of disabling logging.
    gateway.transaction(() => {
      gateway.insertVector(vectorInput("ev-recovered-commit"));
    });
    expect(countRows(db, LOG_TABLE)).toBe(1);
    const committedLog = db
      .prepare(`SELECT * FROM ${quoteIdent(LOG_TABLE)}`)
      .all<Record<string, unknown>>();
    const committedLogText = JSON.stringify(committedLog);
    expect(committedLogText).toContain("ev-recovered-commit");
    expect(committedLogText).not.toContain("ev-rolled-back");
    expect(vectorIndex.has("ev-recovered-commit")).toBe(true);
    expect(vectorIndex.has("ev-rolled-back")).toBe(false);
    expect(spy.state.commits).toHaveLength(1);
    expect(eventOwners(spy.state.commits[0] ?? [])).toEqual([
      "ev-recovered-commit",
    ]);
  });
});

describe("p106-25 counterexample 1b: rolled-back savepoint leaves no visible log or in-memory delta", () => {
  test("nested savepoint rollback drops only its log rows and queued delta while outer commit survives", () => {
    const { db, gateway, vectorIndex, spy } = gatewayFixture();
    expect(tableLikeExists(db, LOG_TABLE)).toBe(true);

    gateway.transaction(() => {
      gateway.insertVector(vectorInput("ev-outer-a"));
      try {
        gateway.transaction(() => {
          gateway.insertVector(vectorInput("ev-inner-b"));
          throw new Error("rollback savepoint p106-25");
        });
      } catch (error) {
        expect(String(error)).toContain("rollback savepoint p106-25");
      }
    });

    expect(countRows(db, LOG_TABLE)).toBe(1);
    const logText = JSON.stringify(
      db.prepare(`SELECT * FROM ${quoteIdent(LOG_TABLE)}`).all(),
    );
    expect(logText).toContain("ev-outer-a");
    expect(logText).not.toContain("ev-inner-b");

    const vectorOwners = db
      .prepare("SELECT owner_id FROM vectors ORDER BY owner_id")
      .all<{ owner_id: string }>()
      .map((row) => row.owner_id);
    expect(vectorOwners).toEqual(["ev-outer-a"]);
    expect(vectorIndex.has("ev-outer-a")).toBe(true);
    expect(vectorIndex.has("ev-inner-b")).toBe(false);
    expect(spy.state.commits).toHaveLength(1);
    expect(eventOwners(spy.state.commits[0] ?? [])).toEqual(["ev-outer-a"]);
  });

  test("matched recovery control: committed nested savepoint contributes its visible log row and delta", () => {
    const { db, gateway, vectorIndex, spy } = gatewayFixture();
    expect(tableLikeExists(db, LOG_TABLE)).toBe(true);

    gateway.transaction(() => {
      gateway.insertVector(vectorInput("ev-outer-a"));
      gateway.transaction(() => {
        gateway.insertVector(vectorInput("ev-outer-b"));
      });
    });

    expect(countRows(db, LOG_TABLE)).toBe(2);
    const logText = JSON.stringify(
      db.prepare(`SELECT * FROM ${quoteIdent(LOG_TABLE)}`).all(),
    );
    expect(logText).toContain("ev-outer-a");
    expect(logText).toContain("ev-outer-b");
    const vectorOwners = db
      .prepare("SELECT owner_id FROM vectors ORDER BY owner_id")
      .all<{ owner_id: string }>()
      .map((row) => row.owner_id);
    expect(vectorOwners).toEqual(["ev-outer-a", "ev-outer-b"]);
    expect(vectorIndex.has("ev-outer-a")).toBe(true);
    expect(vectorIndex.has("ev-outer-b")).toBe(true);
    expect(spy.state.commits).toHaveLength(1);
    expect(eventOwners(spy.state.commits[0] ?? [])).toEqual([
      "ev-outer-a",
      "ev-outer-b",
    ]);
  });
});

describe("p106-25 counterexample 2: read-only reader writes zero durable cursor rows", () => {
  test("recall and a read-only connection observe the log without durable cursor writes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-p106-25-"));
    dirs.push(dir);
    const dbPath = join(dir, "cortex.db");

    const engine = new CortexEngine({ dbPath, embedder, now: () => NOW });
    engines.push(engine);
    const signer = generateKeypair("human:p106-25-reader", "human");
    engine.registerPrincipal(signer);
    const scope = engine.createScope(
      { id: SCOPE, name: SCOPE, kind: "private" },
      signer,
    );
    const evidence = await engine.recordEvidence(
      {
        scopeId: scope.id,
        content: "p106-25 committed vector seed text",
        sourceUri: "test://p106-25/seed",
      },
      signer,
    );
    engine.writeGateway.transaction(() => {
      engine.writeGateway.insertVector(vectorInput(evidence.id));
    });

    const db = engine.db;
    expect(tableLikeExists(db, LOG_TABLE)).toBe(true);
    const logBefore = countRows(db, LOG_TABLE);
    expect(logBefore).toBeGreaterThan(0);
    const fingerprintBefore = databaseFingerprint(db);
    const cursorsBefore = cursorTableSnapshot(db);

    // Application read path (reader query) must not persist a cursor.
    await engine.recall({
      scopeId: scope.id,
      query: "committed vector seed",
      k: 5,
      maxTokens: 4000,
    });

    // Independent genuine read-only connection observes the committed log.
    const ro = new Database(dbPath, { readonly: true });
    try {
      const logRows = ro
        .prepare(`SELECT * FROM ${quoteIdent(LOG_TABLE)}`)
        .all() as Record<string, unknown>[];
      expect(logRows.length).toBeGreaterThan(0);
      const vectorRows = ro
        .prepare("SELECT owner_id FROM vectors")
        .all() as Record<string, unknown>[];
      expect(vectorRows.length).toBeGreaterThan(0);
      expect(() =>
        ro.prepare("CREATE TABLE p106_25_should_fail (x INTEGER)").run(),
      ).toThrow();
    } finally {
      ro.close();
    }

    expect(databaseFingerprint(db)).toBe(fingerprintBefore);
    expect(cursorTableSnapshot(db)).toEqual(cursorsBefore);
    expect(countRows(db, LOG_TABLE)).toBe(logBefore);

    // Matched recovery control: a committed writer mutation still appends a
    // durable log row that the next reader sees; the reader did not advance or
    // consume the shared position.
    engine.writeGateway.transaction(() => {
      engine.writeGateway.insertVector(vectorInput("ev-reader-recovery"));
    });
    expect(countRows(db, LOG_TABLE)).toBe(logBefore + 1);
    const ro2 = new Database(dbPath, { readonly: true });
    try {
      const count = ro2
        .prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(LOG_TABLE)}`)
        .get() as { n: number };
      expect(Number(count.n)).toBe(logBefore + 1);
    } finally {
      ro2.close();
    }
  });
});
