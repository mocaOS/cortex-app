/**
 * Backlog B1 — zero-syscall operational trigger telemetry.
 *
 * `docs/v2/08-ROADMAP-AND-BENCHMARKS.md` §12 names `corrections_per_100_writes`
 * as the single most important number to instrument from day one (it decides
 * whether the derivation ledger is a moat or expensive insurance), and
 * `docs/v2/11-HUB-SCALE-AND-RUST-CORE.md` §8.5 fixes the hard constraint:
 *
 * > No counter may be added to the write path if it costs a syscall; these are
 * > all in-process counters flushed with the audit checkpoint.
 *
 * Both counters pinned here are plain in-process integers read through getters,
 * so this file asserts three things per counter:
 *
 *  1. the number is *exact* against the rows that actually landed (the
 *     hash-chained `audit_log` for writes/corrections, the statement path for
 *     statements/busy errors);
 *  2. reading it costs zero SQL (`prepare` is never re-entered);
 *  3. the trigger fires on a real failure (a genuine `database is locked`
 *     contention, and a simulated `SQLITE_BUSY` message) and *not* on an
 *     ordinary error — the negative control that proves the counter
 *     discriminates instead of counting every throw.
 *
 * No `CORTEX_*` environment variable, no schema column and no extra query is
 * involved: the same numbers come out of a database written by an older build.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  generateKeypair,
  isCorrectionAudit,
  openDatabase,
  type AuditEntry,
  type DatabaseHandle,
  type PrincipalKeypair,
  type ScopeKind,
} from "../src/index.ts";

const NOW = 1_700_000_000_000;

function makeClock(start = NOW) {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

const engines: CortexEngine[] = [];
const handles: DatabaseHandle[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  }
  for (const handle of handles.splice(0)) {
    try {
      handle.close();
    } catch {
      /* already closed */
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = "cortex-b1-telemetry-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

interface Fixture {
  engine: CortexEngine;
  human: PrincipalKeypair;
  scopeId: string;
  clock: ReturnType<typeof makeClock>;
}

function setup(kind: ScopeKind = "team"): Fixture {
  const clock = makeClock();
  const engine = new CortexEngine({ now: clock.now });
  engines.push(engine);
  const human = generateKeypair("human:b1-telemetry", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope({ name: `b1 telemetry ${kind}`, kind }, human);
  return { engine, human, scopeId: scope.id, clock };
}

/** Independently classify the audit rows that actually landed. */
function persistedCensus(engine: CortexEngine): { writes: number; corrections: number } {
  const rows: AuditEntry[] = engine.writeGateway.auditEntries();
  const correctionTypes = new Set(["evidence.supersede", "belief.retract", "forget"]);
  let corrections = 0;
  for (const row of rows) {
    if (correctionTypes.has(row.entryType)) {
      corrections += 1;
      continue;
    }
    const operation = row.metadata?.operation;
    if (
      row.entryType === "belief.assert" &&
      (operation === "supersede" || operation === "contest" || operation === "retract")
    ) {
      corrections += 1;
    }
  }
  return { writes: rows.length, corrections };
}

/** Spy on `prepare`: a getter that runs SQL would show up here. */
function recordPrepared(engine: CortexEngine): string[] {
  const seen: string[] = [];
  const db = engine.db;
  const original = db.prepare.bind(db);
  (db as unknown as { prepare: typeof original }).prepare = (sql: string) => {
    seen.push(sql);
    return original(sql);
  };
  return seen;
}

// ---------------------------------------------------------------------------
// 1. `corrections_per_100_writes` (doc 08 §12.1)
// ---------------------------------------------------------------------------

describe("corrections_per_100_writes is exact, in-process and zero-syscall", () => {
  test("a fresh gateway reports zeros instead of dividing by zero", () => {
    const engine = new CortexEngine({ now: () => NOW });
    engines.push(engine);
    expect(engine.writeGateway.operationalCounters()).toEqual({
      writes: 0,
      corrections: 0,
      correctionsPer100Writes: 0,
    });
  });

  test("every correction shape moves the counter exactly once; additions never do", async () => {
    const { engine, human, scopeId, clock } = setup();

    // `createScope` is the only audit row so far: a write, not a correction.
    expect(engine.writeGateway.operationalCounters()).toEqual({
      writes: 1,
      corrections: 0,
      correctionsPer100Writes: 0,
    });

    const friday = await engine.recordEvidence(
      { scopeId, content: "The release is Friday." },
      human,
    );
    const fridayBelief = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "release.day",
        content: "Release is Friday.",
        derivedFrom: [friday.id],
      },
      human,
    );
    // evidence.record + belief.assert(add): two writes, still no correction.
    expect(engine.writeGateway.operationalCounters()).toEqual({
      writes: 3,
      corrections: 0,
      correctionsPer100Writes: 0,
    });

    const monday = await engine.recordEvidence(
      { scopeId, content: "The release is Monday." },
      human,
    );
    const mondayBelief = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "release.ship",
        content: "Release ships Monday.",
        derivedFrom: [monday.id],
      },
      human,
    );
    expect(engine.writeGateway.operationalCounters()).toEqual({
      writes: 5,
      corrections: 0,
      correctionsPer100Writes: 0,
    });

    // supersede writes TWO audit rows: `belief.retract` for the displaced
    // belief plus `belief.assert` with `operation: "supersede"`. Both are
    // corrections, by different predicates — 7 writes, 2 corrections.
    clock.advance(1_000);
    const saturdayBelief = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "release.day",
        content: "Release is Saturday.",
        derivedFrom: [friday.id],
        operation: "supersede",
        validAt: clock.now(),
      },
      human,
    );
    expect(engine.getBelief(fridayBelief.id)?.standing).toBe("superseded");
    expect(engine.writeGateway.operationalCounters()).toEqual({
      writes: 7,
      corrections: 2,
      correctionsPer100Writes: 28.57,
    });

    // contest: one `belief.assert` whose metadata names the operation.
    const tuesdayBelief = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "release.ship",
        content: "Release ships Tuesday.",
        derivedFrom: [monday.id],
        operation: "contest",
      },
      human,
    );
    expect(engine.getBelief(mondayBelief.id)?.standing).toBe("contested");
    expect(engine.writeGateway.operationalCounters()).toEqual({
      writes: 8,
      corrections: 3,
      correctionsPer100Writes: 37.5,
    });

    // forget(belief) and forget(evidence) are `forget` entry types.
    engine.forget({ scopeId, beliefId: tuesdayBelief.id, reason: "b1: belief forget" }, human);
    expect(engine.writeGateway.operationalCounters()).toEqual({
      writes: 9,
      corrections: 4,
      correctionsPer100Writes: 44.44,
    });
    engine.forget(
      { scopeId, evidenceId: monday.id, reason: "b1: evidence forget", cryptoShred: false },
      human,
    );
    const final = engine.writeGateway.operationalCounters();
    expect(final).toEqual({ writes: 10, corrections: 5, correctionsPer100Writes: 50 });

    // The counter agrees with the hash-chained rows that actually landed, so
    // it cannot drift from the ledger it claims to measure.
    expect(final).toMatchObject(persistedCensus(engine));
    expect(saturdayBelief.standing).not.toBe("retracted");

    // Reading the counters runs no SQL at all: `prepare` is never re-entered,
    // so `/health` can report the rate without moving any store watermark.
    const seen = recordPrepared(engine);
    for (let probe = 0; probe < 50; probe += 1) {
      expect(engine.writeGateway.operationalCounters().writes).toBe(10);
    }
    expect(seen).toEqual([]);
  });

  test("the correction predicate names the three entry types and three operations", () => {
    const base = { scopeId: "scope:b1", payloadHash: "0".repeat(64) } as const;
    expect(isCorrectionAudit({ ...base, entryType: "evidence.supersede" })).toBe(true);
    expect(isCorrectionAudit({ ...base, entryType: "belief.retract" })).toBe(true);
    expect(isCorrectionAudit({ ...base, entryType: "forget" })).toBe(true);
    expect(
      isCorrectionAudit({ ...base, entryType: "belief.assert", metadata: { operation: "supersede" } }),
    ).toBe(true);
    expect(
      isCorrectionAudit({ ...base, entryType: "belief.assert", metadata: { operation: "contest" } }),
    ).toBe(true);
    expect(
      isCorrectionAudit({ ...base, entryType: "belief.assert", metadata: { operation: "retract" } }),
    ).toBe(true);
    // Controls: an ordinary write is never a correction.
    expect(isCorrectionAudit({ ...base, entryType: "evidence.record" })).toBe(false);
    expect(isCorrectionAudit({ ...base, entryType: "belief.assert" })).toBe(false);
    expect(
      isCorrectionAudit({ ...base, entryType: "belief.assert", metadata: { operation: "add" } }),
    ).toBe(false);
    expect(
      isCorrectionAudit({ ...base, entryType: "belief.assert", metadata: { operation: "corroborate" } }),
    ).toBe(false);
    expect(
      isCorrectionAudit({ ...base, entryType: "belief.assert", metadata: { operation: 42 } }),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 2. `journal_busy_rate` (doc 11 §8.1 H2 / §8.5)
// ---------------------------------------------------------------------------

describe("journal_busy_rate counts SQLITE_BUSY on the statement path only", () => {
  test("a genuine write-lock collision increments busyErrors and rethrows", () => {
    const path = join(tempDir(), "busy.db");
    const writer = openDatabase(path);
    const blocked = openDatabase(path);
    handles.push(writer, blocked);
    writer.exec("CREATE TABLE probe (id TEXT PRIMARY KEY)");
    // The daemon's own busy_timeout is 5 s; a test may not wait that long.
    blocked.exec("PRAGMA busy_timeout = 0");

    const before = blocked.busyMetrics?.();
    expect(before).toBeDefined();
    expect(before).toMatchObject({ busyErrors: 0, journalBusyRate: 0 });

    let caught: unknown;
    writer.transaction(() => {
      writer.prepare("INSERT INTO probe (id) VALUES (?)").run("a");
      try {
        blocked.prepare("INSERT INTO probe (id) VALUES (?)").run("b");
      } catch (err) {
        caught = err;
      }
    });

    // Verbatim rethrow: the caller still sees SQLite's own error object.
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toMatch(/database is locked|SQLITE_BUSY/iu);

    const after = blocked.busyMetrics?.();
    expect(after?.busyErrors).toBe(1);
    expect(after?.totalStatements).toBe((before?.totalStatements ?? Number.NaN) + 1);
    // `.run()` is a write call, so the H2 denominator moved with it.
    expect(after?.totalWrites).toBe((before?.totalWrites ?? Number.NaN) + 1);
    expect(after?.journalBusyRate).toBe(
      Number((((after?.busyErrors ?? 0) / (after?.totalWrites ?? 1)) * 100).toFixed(4)),
    );
    // One busy write out of every write this handle ever issued — the rate is
    // a share of writes, never of statements.
    expect(after?.journalBusyRate).toBeGreaterThan(0);
    expect(after?.journalBusyRate).toBe(
      Number(((1 / (after?.totalWrites ?? 1)) * 100).toFixed(4)),
    );
  });

  test("a simulated SQLITE_BUSY message is counted; an ordinary error is not", () => {
    const db = openDatabase(":memory:");
    handles.push(db);
    db.exec("CREATE TABLE probe (id TEXT PRIMARY KEY)");
    db.exec(`CREATE TRIGGER probe_busy BEFORE INSERT ON probe
BEGIN
  SELECT RAISE(ABORT, 'SQLITE_BUSY: database is locked');
END;`);

    const insert = db.prepare("INSERT INTO probe (id) VALUES (?)");
    const beforeBusy = db.busyMetrics?.();
    expect(beforeBusy).toMatchObject({ busyErrors: 0, journalBusyRate: 0 });

    let busyError: unknown;
    try {
      insert.run("b1");
    } catch (err) {
      busyError = err;
    }
    expect(busyError).toBeInstanceOf(Error);
    expect((busyError as Error).message).toContain("SQLITE_BUSY");
    const afterBusy = db.busyMetrics?.();
    expect(afterBusy?.busyErrors).toBe(1);
    expect(afterBusy?.totalStatements).toBe((beforeBusy?.totalStatements ?? Number.NaN) + 1);
    expect(afterBusy?.totalWrites).toBe((beforeBusy?.totalWrites ?? Number.NaN) + 1);
    expect(afterBusy?.journalBusyRate).toBe(
      Number(((1 / (afterBusy?.totalWrites ?? 1)) * 100).toFixed(4)),
    );

    // Negative control: a throw that is NOT a journal race moves the activity
    // counter only, so the rate can discriminate rather than count throws. The
    // DDL batches are writes, the two reads are not: treating a read as a write
    // would dilute H2 and make this assertion false.
    db.exec("CREATE TABLE gone (id TEXT PRIMARY KEY)");
    const readGone = db.prepare("SELECT * FROM gone");
    expect(readGone.all()).toEqual([]);
    db.exec("DROP TABLE gone");
    expect(() => readGone.all()).toThrow();
    const afterControl = db.busyMetrics?.();
    expect(afterControl?.busyErrors).toBe(1);
    expect(afterControl?.totalStatements).toBe((afterBusy?.totalStatements ?? Number.NaN) + 4);
    expect(afterControl?.totalWrites).toBe((afterBusy?.totalWrites ?? Number.NaN) + 2);
    expect(afterControl?.journalBusyRate).toBe(
      Number(((1 / (afterControl?.totalWrites ?? 1)) * 100).toFixed(4)),
    );

    // And the getter itself is free: no prepare, no statement count change.
    const seen: string[] = [];
    const original = db.prepare.bind(db);
    (db as unknown as { prepare: typeof original }).prepare = (sql: string) => {
      seen.push(sql);
      return original(sql);
    };
    const before = db.busyMetrics?.();
    for (let probe = 0; probe < 50; probe += 1) db.busyMetrics?.();
    expect(seen).toEqual([]);
    expect(db.busyMetrics?.()).toEqual(before as never);
  });

  test("the H2 denominator counts writes, not reads", () => {
    const db = openDatabase(":memory:");
    handles.push(db);
    db.exec("CREATE TABLE probe (id TEXT PRIMARY KEY)");
    const insert = db.prepare("INSERT INTO probe (id) VALUES (?)");
    const select = db.prepare("SELECT COUNT(*) AS n FROM probe");
    const before = db.busyMetrics?.();
    if (!before) throw new Error("busyMetrics missing");

    // Reads: activity moves, the H2 denominator never does.
    for (let read = 0; read < 5; read += 1) select.get();
    select.all();
    expect(db.busyMetrics?.()).toMatchObject({
      totalStatements: before.totalStatements + 6,
      totalWrites: before.totalWrites,
      journalBusyRate: 0,
    });

    // A parameterised write and a mutating `exec()` batch both count.
    insert.run("a");
    db.exec("INSERT INTO probe (id) VALUES ('b')");
    // A read-only PRAGMA is not a write; a `PRAGMA … = …` assignment is.
    db.exec("PRAGMA data_version");
    const afterPragmas = db.busyMetrics?.();
    expect(afterPragmas?.totalWrites).toBe(before.totalWrites + 2);
    db.exec("PRAGMA temp_store = MEMORY");
    expect(db.busyMetrics?.().totalWrites).toBe(before.totalWrites + 3);

    // A 10k-statement read burst cannot dilute the trigger below 0.5 %.
    for (let read = 0; read < 10_000; read += 1) select.get();
    const readsOnly = db.busyMetrics?.();
    expect(readsOnly?.totalWrites).toBe(before.totalWrites + 3);
    expect(readsOnly?.journalBusyRate).toBe(0);

    db.exec(`CREATE TRIGGER probe_busy BEFORE INSERT ON probe
BEGIN
  SELECT RAISE(ABORT, 'SQLITE_BUSY: database is locked');
END;`);
    const beforeBusyWrite = db.busyMetrics?.();
    expect(() => insert.run("c")).toThrow();
    const mixed = db.busyMetrics?.();
    expect(mixed?.busyErrors).toBe(1);
    expect(mixed?.totalWrites).toBe((beforeBusyWrite?.totalWrites ?? Number.NaN) + 1);
    expect(mixed?.journalBusyRate).toBe(
      Number(((1 / (mixed?.totalWrites ?? 1)) * 100).toFixed(4)),
    );

    // The whole point of H2's write denominator: in this read-heavy process the
    // honest rate fires the documented `> 0.5 %` trigger while the same error
    // divided by statements would read as noise and never fire.
    expect(mixed?.journalBusyRate).toBeGreaterThanOrEqual(0.5);
    const dilutedRate = Number(((1 / (mixed?.totalStatements ?? 1)) * 100).toFixed(4));
    expect(dilutedRate).toBeLessThan(0.5);

    // Comments do not hide the keyword: a comment-led DDL batch is a write, a
    // comment-led `SELECT` is not.
    const beforeComments = db.busyMetrics?.();
    db.exec("-- a batch\n-- with two comments\nCREATE TABLE t2 (id TEXT PRIMARY KEY)");
    expect(db.busyMetrics?.().totalWrites).toBe((beforeComments?.totalWrites ?? Number.NaN) + 1);
    const beforeCommentRead = db.busyMetrics?.();
    db.exec("/* read-only */ SELECT COUNT(*) FROM probe");
    expect(db.busyMetrics?.().totalWrites).toBe(beforeCommentRead?.totalWrites ?? Number.NaN);
  });

  test("the engine's own handle reports a rate but never a false positive", async () => {
    const { engine, human, scopeId } = setup();
    await engine.recordEvidence({ scopeId, content: "The release is Friday." }, human);
    const metrics = engine.db.busyMetrics?.();
    expect(metrics).toBeDefined();
    expect(metrics?.totalStatements).toBeGreaterThan(0);
    expect(metrics?.totalWrites).toBeGreaterThan(0);
    expect(metrics?.totalWrites).toBeLessThanOrEqual(metrics?.totalStatements ?? 0);
    expect(metrics?.busyErrors).toBe(0);
    expect(metrics?.journalBusyRate).toBe(0);
  });
});
