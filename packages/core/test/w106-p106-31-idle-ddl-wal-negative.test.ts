/**
 * Wave 106 p106-31 negative control — idle ticks must not execute DDL, write,
 * grow the WAL, or accumulate lock waits.
 *
 * The known-bad regression class is a drain/readiness/health path that lazily
 * "ensures" schema (`CREATE TABLE/INDEX IF NOT EXISTS ...`) or records
 * telemetry on every idle tick. On an already-initialized DB with zero due
 * work, 200 consecutive ticks must execute ZERO DDL statements, perform ZERO
 * writes, leave the schema fingerprint/schema_version unchanged, keep WAL
 * growth within one page, and complete under a concurrent writer lock with
 * zero busy errors and no busy-timeout waits.
 *
 * Matched controls on the same fixture prove the instruments are sensitive:
 * engine init and one active `learning.consolidate` drain do execute DDL and
 * writes and grow the WAL, then 200 post-work idle ticks go back to zero DDL,
 * zero writes and bounded WAL, with readiness reporting ready.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  generateKeypair,
  openDatabase,
  type DatabaseHandle,
  type PrincipalKeypair,
  type SqlValue,
  type Statement,
} from "../src/index.ts";
import { readLearningReadiness } from "../../cli/src/p97-learning-readiness.ts";
import {
  createCortexHttpServer,
  type CortexHttpServer,
} from "../../cli/src/server.ts";

const NOW = Date.UTC(2026, 11, 29, 12);
const IDLE_TICKS = 200;
const ONE_SQLITE_PAGE = 4096;
const BUSY_TIMEOUT_MS = 100;

const DDL_PATTERN =
  /\b(?:CREATE|ALTER|DROP)\s+(?:(?:TEMP|TEMPORARY|UNIQUE|VIRTUAL)\s+)*(?:TABLE|INDEX|VIEW|TRIGGER)\b/iu;

interface SqlCall {
  sql: string;
  via: string;
}

interface InstrumentedDatabase {
  db: DatabaseHandle;
  raw: DatabaseHandle;
  executed: SqlCall[];
  reset(): void;
  ddl(): SqlCall[];
}

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup === undefined) continue;
    try {
      await cleanup();
    } catch {
      /* cleanup must not hide the assertion */
    }
  }
});

function isDdl(sql: string): boolean {
  return DDL_PATTERN.test(sql);
}

function wrapStatement(
  raw: Statement,
  onExecute: (sql: string, via: string) => void,
  sql: string,
): Statement {
  const wrapped: Statement = {
    run: (...params: SqlValue[]) => {
      onExecute(sql, "run");
      return raw.run(...params);
    },
    get: <T = Record<string, unknown>>(...params: SqlValue[]) => {
      onExecute(sql, "get");
      return raw.get<T>(...params);
    },
    all: <T = Record<string, unknown>>(...params: SqlValue[]) => {
      onExecute(sql, "all");
      return raw.all<T>(...params);
    },
    finalize: () => raw.finalize(),
  };
  if (typeof raw.iterate === "function") {
    wrapped.iterate = <T = Record<string, unknown>>(...params: SqlValue[]) => {
      onExecute(sql, "iterate");
      return raw.iterate!<T>(...params);
    };
  }
  return wrapped;
}

/**
 * Records every executed SQL statement (exec plus prepared statement
 * run/get/all/iterate), not merely schema changes, so a no-op
 * `CREATE TABLE IF NOT EXISTS` on an idle tick still counts as DDL.
 */
function instrumentDatabase(dbPath: string): InstrumentedDatabase {
  const raw = openDatabase(dbPath);
  const executed: SqlCall[] = [];
  const record = (sql: string, via: string): void => {
    executed.push({ sql, via });
  };
  const db: DatabaseHandle = {
    driver: raw.driver,
    path: raw.path,
    exec(sql: string): void {
      record(sql, "exec");
      raw.exec(sql);
    },
    prepare(sql: string): Statement {
      return wrapStatement(raw.prepare(sql), record, sql);
    },
    transaction<T>(fn: () => T): T {
      return raw.transaction(fn);
    },
    close(): void {
      raw.close();
    },
    ...(typeof raw.busyMetrics === "function"
      ? { busyMetrics: () => raw.busyMetrics!() }
      : {}),
    ...(typeof raw.transactionAsync === "function"
      ? {
          transactionAsync: <T>(fn: () => Promise<T>) =>
            raw.transactionAsync!<T>(fn),
        }
      : {}),
  };
  return {
    db,
    raw,
    executed,
    reset: () => {
      executed.length = 0;
    },
    ddl: () => executed.filter((call) => isDdl(call.sql)),
  };
}

function schemaFingerprint(db: DatabaseHandle): string {
  const rows = db
    .prepare(
      "SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name",
    )
    .all<Record<string, unknown>>();
  return JSON.stringify(rows);
}

function pragmaNumber(db: DatabaseHandle, pragma: string): number {
  const row = db
    .prepare(`PRAGMA ${pragma}`)
    .get<Record<string, unknown>>();
  const value = row ? Object.values(row)[0] : 0;
  return typeof value === "bigint"
    ? Number(value)
    : typeof value === "number" && Number.isFinite(value)
      ? value
      : 0;
}

function walBytes(dbPath: string): number {
  try {
    return statSync(`${dbPath}-wal`).size;
  } catch {
    return 0;
  }
}

interface Fixture {
  dir: string;
  dbPath: string;
  engine: CortexEngine;
  server: CortexHttpServer;
  signer: PrincipalKeypair;
  scopeId: string;
  workOrderId: string | undefined;
  instrumented: InstrumentedDatabase;
}

async function makeFixture(
  withOpenLearningWork: boolean,
): Promise<Fixture> {
  const dir = mkdtempSync(
    join(
      tmpdir(),
      withOpenLearningWork
        ? "cortex-p106-31-idle-active-"
        : "cortex-p106-31-idle-",
    ),
  );
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "cortex.db");
  const instrumented = instrumentDatabase(dbPath);
  cleanups.push(() => {
    try {
      instrumented.raw.close();
    } catch {
      /* engine cleanup may have already closed the handle */
    }
  });
  const engine = new CortexEngine({
    db: instrumented.db,
    now: () => NOW,
    repairPaused: true,
  });
  cleanups.push(() => {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  });

  const signer = generateKeypair("human:p106-31-idle", "human");
  engine.registerPrincipal(signer);
  const scopeId = engine.createScope(
    { name: "p106-31 idle control", kind: "private" },
    signer,
  ).id;
  engine.grantContinuity(scopeId, signer.principalId);
  engine.configureLearning(
    scopeId,
    {
      purposes: ["stage", "promote"],
      ttlMs: 60_000,
      privacy: "minimize",
    },
    signer,
  );

  let workOrderId: string | undefined;
  if (withOpenLearningWork) {
    const sessionId = "session:p106-31-active";
    const eventId = "evt:p106-31-active";
    const staged = engine.appendLearningEvents(
      {
        scopeId,
        sessionId,
        consent: true,
        events: [
          {
            eventId,
            sequence: 1,
            role: "user",
            content: "Route ordinary parcels through Blue depot.",
            timestamp: NOW,
            final: true,
          },
        ],
      },
      signer,
    );
    const receipt = staged.receipts[0];
    if (receipt === undefined || receipt.revision === undefined) {
      throw new Error("fixture expected a staged learning receipt with revision");
    }
    const promoted = await engine.promoteLearningEvent(
      {
        scopeId,
        sessionId,
        eventId,
        revision: receipt.revision,
        consent: true,
      },
      signer,
    );
    workOrderId = promoted.workOrderId;
    const order = engine.getWorkOrder(workOrderId);
    if (order === undefined || order.status !== "open") {
      throw new Error("fixture expected one open learning work order");
    }
  }

  const server = createCortexHttpServer(engine, signer, {
    host: "127.0.0.1",
    defaultScopeId: scopeId,
    dataDir: dir,
  });
  cleanups.push(async () => {
    await server.close();
  });

  // Instrument wiring control: opening the DB + engine/server init ran DDL.
  expect(instrumented.ddl().length).toBeGreaterThan(0);

  return {
    dir,
    dbPath,
    engine,
    server,
    signer,
    scopeId,
    workOrderId,
    instrumented,
  };
}

async function probeHealth(
  server: CortexHttpServer,
): Promise<Record<string, unknown>> {
  const response = await server.handle(
    new Request("http://127.0.0.1/health", { method: "GET" }),
  );
  const text = await response.text();
  expect(response.status).toBe(200);
  expect(text.trim().length).toBeGreaterThan(0);
  return JSON.parse(text) as Record<string, unknown>;
}

interface IdleTickSummary {
  anomalies: string[];
  maxTickMs: number;
  totalMs: number;
  walMaxBytes: number;
  firstReadinessReady: boolean | undefined;
  firstHealthReadinessReady: boolean | undefined;
}

async function runIdleTicks(
  fixture: Fixture,
  label: string,
): Promise<IdleTickSummary> {
  const { engine, server, signer, scopeId, dbPath } = fixture;
  const anomalies: string[] = [];
  let maxTickMs = 0;
  let walMaxBytes = walBytes(dbPath);
  let firstReadinessReady: boolean | undefined;
  let firstHealthReadinessReady: boolean | undefined;
  const loopStarted = performance.now();

  for (let tick = 0; tick < IDLE_TICKS; tick += 1) {
    const tickStarted = performance.now();
    const drain = await engine.drainLearningIntents(scopeId, 10, signer);
    if (
      drain.processed !== 0 ||
      drain.completed.length !== 0 ||
      drain.skipped !== 0 ||
      drain.proposed !== 0 ||
      drain.failed.length !== 0
    ) {
      anomalies.push(
        `${label} tick ${tick}: idle drain not a no-op: ${JSON.stringify(drain)}`,
      );
    }
    const readiness = readLearningReadiness({
      db: engine.db,
      scopeIds: [scopeId],
      nowMs: NOW,
    });
    if (tick === 0) firstReadinessReady = readiness.ready;
    if (readiness.queuedJobs !== 0 || readiness.oldestQueuedAgeMs !== null) {
      anomalies.push(
        `${label} tick ${tick}: readiness manufactured queued work: ${JSON.stringify({
          queuedJobs: readiness.queuedJobs,
          oldestQueuedAgeMs: readiness.oldestQueuedAgeMs,
        })}`,
      );
    }
    const health = await probeHealth(server);
    if (health["status"] !== "ok") {
      anomalies.push(
        `${label} tick ${tick}: health status ${JSON.stringify(health["status"])}`,
      );
    }
    if (tick === 0) {
      const learningReadiness = health["learningReadiness"] as
        | { ready?: boolean }
        | undefined;
      firstHealthReadinessReady = learningReadiness?.ready;
    }
    const elapsed = performance.now() - tickStarted;
    if (elapsed > maxTickMs) maxTickMs = elapsed;
    const wal = walBytes(dbPath);
    if (wal > walMaxBytes) walMaxBytes = wal;
  }

  return {
    anomalies,
    maxTickMs,
    totalMs: performance.now() - loopStarted,
    walMaxBytes,
    firstReadinessReady,
    firstHealthReadinessReady,
  };
}

describe("p106-31 idle DDL/WAL negative controls", () => {
  test(
    "200 consecutive idle drain/readiness/health ticks execute zero DDL, zero writes, bounded WAL and no lock waits",
    async () => {
      const fixture = await makeFixture(false);
      const { engine, dbPath, instrumented, scopeId } = fixture;

      // Matched active-work control asserts an empty idle scope first.
      expect(engine.listWorkOrders(scopeId)).toHaveLength(0);

      // Hold a concurrent RESERVED write lock on a second connection. WAL
      // readers must never wait on it; an idle path that issues DDL/DML will
      // hit the 100 ms busy_timeout, accumulating busy errors/latency.
      const lockDb = openDatabase(dbPath);
      try {
        lockDb.exec("PRAGMA busy_timeout = 100");
        lockDb.exec("BEGIN IMMEDIATE");
        instrumented.raw.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);

        // Baseline AFTER init/server construction and lock acquisition.
        instrumented.reset();
        const busyBefore = instrumented.raw.busyMetrics!();
        const schemaBefore = schemaFingerprint(instrumented.raw);
        const schemaVersionBefore = pragmaNumber(
          instrumented.raw,
          "schema_version",
        );
        const walBefore = walBytes(dbPath);

        const summary = await runIdleTicks(fixture, "idle-locked");

        const executedAfter = instrumented.executed.slice();
        const idleDdl = executedAfter.filter((call) => isDdl(call.sql));
        const busyAfter = instrumented.raw.busyMetrics!();
        const schemaAfter = schemaFingerprint(instrumented.raw);
        const schemaVersionAfter = pragmaNumber(
          instrumented.raw,
          "schema_version",
        );
        const walAfter = walBytes(dbPath);

        expect(summary.anomalies).toEqual([]);
        expect(executedAfter.length).toBeGreaterThan(0);
        expect(idleDdl).toEqual([]);
        expect(schemaAfter).toBe(schemaBefore);
        expect(schemaVersionAfter).toBe(schemaVersionBefore);

        // Zero writes and zero busy/lock waits: only the read side advanced.
        expect(busyAfter.totalWrites - busyBefore.totalWrites).toBe(0);
        expect(busyAfter.busyErrors - busyBefore.busyErrors).toBe(0);
        expect(busyAfter.journalBusyRate).toBe(0);
        expect(busyAfter.totalStatements - busyBefore.totalStatements).toBeGreaterThan(0);

        // 200 idle ticks must not append unbounded WAL frames.
        expect(walAfter - walBefore).toBeLessThanOrEqual(ONE_SQLITE_PAGE);
        expect(summary.walMaxBytes - walBefore).toBeLessThanOrEqual(ONE_SQLITE_PAGE);

        // No busy-timeout accumulation across the locked idle loop.
        expect(summary.maxTickMs).toBeLessThan(500);
        expect(summary.totalMs).toBeLessThan(10_000);
      } finally {
        try {
          lockDb.exec("ROLLBACK");
        } catch {
          /* lock may already be released */
        }
        try {
          lockDb.close();
        } catch {
          /* already closed */
        }
      }
    },
    30_000,
  );

  test(
    "matched active-work control drains once with DDL/writes/WAL growth, then 200 idle ticks return to zero DDL and bounded WAL",
    async () => {
      const fixture = await makeFixture(true);
      const {
        engine,
        dbPath,
        instrumented,
        signer,
        scopeId,
        workOrderId,
        server,
      } = fixture;
      expect(workOrderId).toBeDefined();
      if (workOrderId === undefined) return;

      instrumented.reset();
      const busyBeforeActive = instrumented.raw.busyMetrics!();
      const schemaVersionBeforeActive = pragmaNumber(
        instrumented.raw,
        "schema_version",
      );
      const walBeforeActive = walBytes(dbPath);

      const drained = await engine.drainLearningIntents(scopeId, 10, signer);
      expect(drained.processed).toBe(1);
      expect(drained.completed).toEqual([workOrderId]);
      expect(drained.proposed).toBeGreaterThan(0);
      expect(drained.failed).toEqual([]);
      expect(drained.skipped).toBe(0);
      const order = engine.getWorkOrder(workOrderId);
      expect(order?.status).toBe("done");
      expect(order?.result?.kind).toBe("learning.consolidate");
      expect(order?.result?.standing).toBe("proposed");

      // The same recorder/counters must observe the active path's DDL/writes.
      const activeDdl = instrumented.ddl();
      expect(activeDdl.length).toBeGreaterThan(0);
      expect(
        activeDdl.some((call) =>
          /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+learning_drain_state/iu.test(
            call.sql,
          ),
        ),
      ).toBe(true);
      const busyAfterActive = instrumented.raw.busyMetrics!();
      expect(
        busyAfterActive.totalWrites - busyBeforeActive.totalWrites,
      ).toBeGreaterThan(0);
      const walAfterActive = walBytes(dbPath);
      expect(walAfterActive).toBeGreaterThan(walBeforeActive);
      expect(
        pragmaNumber(instrumented.raw, "schema_version"),
      ).toBeGreaterThan(schemaVersionBeforeActive);

      // Health/readiness now observe the drained state as ready.
      const activeHealth = await probeHealth(server);
      const activeLearningReadiness = activeHealth["learningReadiness"] as
        | { ready?: boolean }
        | undefined;
      expect(activeLearningReadiness?.ready).toBe(true);

      // Recovery: after the active work is done, identical ticks are idle
      // again and must emit zero DDL, zero writes and bounded WAL.
      instrumented.reset();
      const busyBeforeRecovery = instrumented.raw.busyMetrics!();
      const schemaBeforeRecovery = schemaFingerprint(instrumented.raw);
      const schemaVersionBeforeRecovery = pragmaNumber(
        instrumented.raw,
        "schema_version",
      );
      const walBeforeRecovery = walBytes(dbPath);

      const recovery = await runIdleTicks(fixture, "post-active-recovery");

      const recoveryCalls = instrumented.executed.slice();
      const recoveryDdl = recoveryCalls.filter((call) => isDdl(call.sql));
      const busyAfterRecovery = instrumented.raw.busyMetrics!();
      const schemaAfterRecovery = schemaFingerprint(instrumented.raw);
      const schemaVersionAfterRecovery = pragmaNumber(
        instrumented.raw,
        "schema_version",
      );
      const walAfterRecovery = walBytes(dbPath);

      expect(recovery.anomalies).toEqual([]);
      expect(recoveryDdl).toEqual([]);
      expect(schemaAfterRecovery).toBe(schemaBeforeRecovery);
      expect(schemaVersionAfterRecovery).toBe(schemaVersionBeforeRecovery);
      expect(
        busyAfterRecovery.totalWrites - busyBeforeRecovery.totalWrites,
      ).toBe(0);
      expect(
        busyAfterRecovery.busyErrors - busyBeforeRecovery.busyErrors,
      ).toBe(0);
      expect(busyAfterRecovery.journalBusyRate).toBe(0);
      expect(walAfterRecovery - walBeforeRecovery).toBeLessThanOrEqual(
        ONE_SQLITE_PAGE,
      );
      expect(
        recovery.walMaxBytes - walBeforeRecovery,
      ).toBeLessThanOrEqual(ONE_SQLITE_PAGE);
      expect(recovery.firstReadinessReady).toBe(true);
      expect(recovery.firstHealthReadinessReady).toBe(true);
      expect(recovery.maxTickMs).toBeLessThan(500);
      expect(recovery.totalMs).toBeLessThan(10_000);
    },
    30_000,
  );
});
