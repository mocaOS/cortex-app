/**
 * Backlog D4a — durable daemon job store.
 *
 * `DaemonJobStore` is the operational bookkeeping layer that lets background
 * `ingest`, `enrich`, `reembed` and `forget` jobs outlive the process that
 * started them. The contract pinned here is deliberately narrow:
 *
 *  1. **Durability.** A job written by one store instance is readable, with
 *     its request/progress/result payloads intact, after the database handle is
 *     closed and reopened (the SQLite file, not a `Map`, is the source of truth).
 *  2. **Restart recovery.** `recoverOrphans()` marks another owner's `queued`
 *     or `running` rows `interrupted` with a terminal timestamp and an
 *     operator-readable error, while the current owner's live jobs keep
 *     running and already-terminal rows are never rewritten.
 *  3. **Bounded history.** Terminal rows are pruned per `kind` down to
 *     `maxHistoryPerKind` newest entries on every terminal transition, and
 *     `queued`/`running` rows are never pruned, so recovery can still see them.
 *  4. **Scope isolation.** `list({ scopeIds })` and `activeSummary(scopes)`
 *     treat an allowlist as an allowlist: a foreign scope's jobs are invisible,
 *     an empty allowlist sees nothing, and one tenant can never make another
 *     tenant's `/health` read `busy: true`.
 *  5. **Additive schema.** `daemon_jobs` is created with
 *     `CREATE TABLE IF NOT EXISTS`; no core table (evidence, beliefs,
 *     tombstones) is touched, preserving OB-02 and OB-09.
 *
 * Every red test below is written against the D4a brief, not against the
 * implementation: a missing store fails the whole file, and each behaviour has
 * a control assertion (the untouched row, the foreign scope, the active row
 * that survived pruning).
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { openDatabase, type DatabaseHandle } from "@mocaos/cortex-core";

import {
  DaemonJobStore,
  DAEMON_JOB_KINDS,
  DEFAULT_DAEMON_JOB_HISTORY,
  ensureDaemonJobsSchema,
  type DaemonJobCreate,
  type DaemonJobKind,
  type DaemonJobRecord,
} from "../src/daemon-jobs.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const handles: DatabaseHandle[] = [];
const tempDirs: string[] = [];

function memoryDb(): DatabaseHandle {
  const db = openDatabase(":memory:");
  handles.push(db);
  return db;
}

function fileDb(): { db: DatabaseHandle; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "cortex-daemon-jobs-"));
  tempDirs.push(dir);
  const path = join(dir, "cortex.sqlite");
  const db = openDatabase(path);
  handles.push(db);
  return { db, path };
}

afterEach(() => {
  for (const db of handles.splice(0)) {
    try {
      db.close();
    } catch {
      // already closed by the test
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

/** Monotonic fake clock: every fixture row gets a distinct `created_at`. */
let clock = 1_000;
function tick(step = 1): number {
  clock += step;
  return clock;
}

interface StoreOptions {
  owner?: string;
  pid?: number;
  maxHistoryPerKind?: number;
}

function makeStore(db: DatabaseHandle, options: StoreOptions = {}): DaemonJobStore {
  return new DaemonJobStore(db, {
    owner: options.owner ?? "boot-a",
    pid: options.pid ?? 4_242,
    maxHistoryPerKind: options.maxHistoryPerKind,
    now: () => clock,
  });
}

function job(overrides: Partial<DaemonJobCreate> & { id: string }): DaemonJobCreate {
  return {
    kind: "ingest",
    scopeId: "scope-a",
    createdAt: tick(),
    ...overrides,
  };
}

function count(db: DatabaseHandle, where: string, ...params: Array<string | number>): number {
  return (
    db
      .prepare(`SELECT COUNT(*) AS n FROM daemon_jobs WHERE ${where}`)
      .get<{ n: number }>(...params)?.n ?? 0
  );
}

function ids(records: readonly DaemonJobRecord[]): string[] {
  return records.map((record) => record.id);
}

// ---------------------------------------------------------------------------
// CRUD round-trip and persistence
// ---------------------------------------------------------------------------

describe("DaemonJobStore CRUD", () => {
  test("round-trips every job kind with serialized request, progress and result", () => {
    const db = memoryDb();
    const store = makeStore(db);

    const kinds: DaemonJobKind[] = ["ingest", "enrich", "reembed", "forget"];
    expect(DAEMON_JOB_KINDS).toEqual(kinds);

    for (const [index, kind] of kinds.entries()) {
      store.create(
        job({
          id: `job-${kind}`,
          kind,
          scopeId: index % 2 === 0 ? "scope-a" : "scope-b",
          request: { kind, nested: { depth: index } },
          progress: { done: index, total: kinds.length },
          result: index === 0 ? { evidenceIds: ["ev-1", "ev-2"] } : undefined,
          phase: index === 0 ? "accepting" : undefined,
        }),
      );
    }

    for (const [index, kind] of kinds.entries()) {
      const record = store.get(`job-${kind}`);
      expect(record?.kind).toBe(kind);
      expect(record?.status).toBe("queued");
      expect(record?.scopeId).toBe(index % 2 === 0 ? "scope-a" : "scope-b");
      expect(record?.owner).toBe("boot-a");
      expect(record?.pid).toBe(4_242);
      expect(record?.request).toEqual({ kind, nested: { depth: index } });
      expect(record?.progress).toEqual({ done: index, total: kinds.length });
      expect(record?.createdAt).toBeGreaterThan(0);
    }
    expect(store.get("job-ingest")?.result).toEqual({ evidenceIds: ["ev-1", "ev-2"] });
    expect(store.get("job-ingest")?.phase).toBe("accepting");
    expect(store.get("job-enrich")?.result).toBeUndefined();

    // Newest first, tie-broken by id, across every kind.
    expect(ids(store.list())).toEqual([
      "job-forget",
      "job-reembed",
      "job-enrich",
      "job-ingest",
    ]);
  });

  test("persists jobs and their payloads across a database close/reopen", () => {
    const { db, path } = fileDb();
    const before = makeStore(db);
    before.create(
      job({
        id: "survivor",
        kind: "enrich",
        status: "running",
        request: { mode: "full", concurrency: 4 },
        progress: { enrichedEvidence: 12, activeEvidence: 40 },
        phase: "extracting",
        startedAt: tick(),
        heartbeatAt: tick(),
      }),
    );

    // A second job type with a different shape proves the table is generic.
    before.create(
      job({
        id: "forget-1",
        kind: "forget",
        scopeId: "scope-b",
        request: { evidenceIds: ["ev-9"] },
      }),
    );
    db.close();

    const reopened = openDatabase(path);
    handles.push(reopened);
    const after = makeStore(reopened, { owner: "boot-b", pid: 99 });

    const survivor = after.get("survivor");
    expect(survivor?.status).toBe("running");
    expect(survivor?.owner).toBe("boot-a");
    expect(survivor?.pid).toBe(4_242);
    expect(survivor?.request).toEqual({ mode: "full", concurrency: 4 });
    expect(survivor?.progress).toEqual({ enrichedEvidence: 12, activeEvidence: 40 });
    expect(survivor?.phase).toBe("extracting");
    expect(after.list().map((record) => record.id).sort()).toEqual(["forget-1", "survivor"]);
    expect(after.latestForScope("forget", "scope-b")?.id).toBe("forget-1");
  });

  test("tolerates corrupt payload JSON instead of throwing", () => {
    const db = memoryDb();
    const store = makeStore(db);
    store.create(
      job({
        id: "corrupt",
        kind: "enrich",
        request: { mode: "full" },
        progress: { enrichedEvidence: 1 },
      }),
    );
    db.prepare(
      "UPDATE daemon_jobs SET request_json = ?, progress_json = ?, result_json = ? WHERE id = ?",
    ).run("{not json", "null", "[unterminated", "corrupt");

    const record = store.get("corrupt");
    expect(record?.id).toBe("corrupt");
    expect(record?.status).toBe("queued");
    expect(record?.request).toBeUndefined();
    expect(record?.progress).toBeUndefined();
    expect(record?.result).toBeUndefined();
    expect(store.latestForScope("enrich", "scope-a")?.id).toBe("corrupt");
  });

  test("updates lifecycle fields, heartbeats and terminal outcomes", () => {
    const db = memoryDb();
    const store = makeStore(db);
    const createdAt = tick();
    store.create(job({ id: "lifecycle", createdAt }));

    const startedAt = tick();
    const running = store.update("lifecycle", {
      status: "running",
      startedAt,
      heartbeatAt: startedAt,
      phase: "uploading",
      progress: { accepted: 2, total: 10 },
    });
    expect(running?.status).toBe("running");
    expect(running?.startedAt).toBe(startedAt);
    expect(running?.heartbeatAt).toBe(startedAt);
    expect(running?.phase).toBe("uploading");
    expect(running?.progress).toEqual({ accepted: 2, total: 10 });

    const heartbeatAt = tick(5);
    const beaten = store.update("lifecycle", { heartbeatAt });
    expect(beaten?.status).toBe("running");
    expect(beaten?.heartbeatAt).toBe(heartbeatAt);
    expect(beaten?.startedAt).toBe(startedAt);

    const finishedAt = tick(5);
    const done = store.update("lifecycle", {
      status: "completed",
      lastStatus: "completed",
      phase: null,
      heartbeatAt: finishedAt,
      finishedAt,
      result: { evidenceIds: ["ev-1"] },
    });
    expect(done?.status).toBe("completed");
    expect(done?.lastStatus).toBe("completed");
    expect(done?.phase).toBeUndefined();
    expect(done?.finishedAt).toBe(finishedAt);
    expect(done?.result).toEqual({ evidenceIds: ["ev-1"] });
    expect(done?.error).toBeUndefined();
    expect(store.get("lifecycle")?.progress).toEqual({ accepted: 2, total: 10 });
  });

  test("rejects duplicate ids and no-ops updates for unknown ids", () => {
    const db = memoryDb();
    const store = makeStore(db);
    const record = job({ id: "once" });
    store.create(record);
    expect(() => store.create(record)).toThrow();
    expect(store.update("missing", { status: "running" })).toBeUndefined();
    expect(store.get("missing")).toBeUndefined();
  });

  test("latestForScope returns only the newest job of that kind", () => {
    const db = memoryDb();
    const store = makeStore(db);
    store.create(job({ id: "ingest-old", kind: "ingest", scopeId: "scope-a" }));
    store.create(job({ id: "ingest-new", kind: "ingest", scopeId: "scope-a" }));
    store.create(job({ id: "enrich-new", kind: "enrich", scopeId: "scope-a" }));
    store.create(job({ id: "ingest-b", kind: "ingest", scopeId: "scope-b" }));

    expect(store.latestForScope("ingest", "scope-a")?.id).toBe("ingest-new");
    expect(store.latestForScope("ingest", "scope-b")?.id).toBe("ingest-b");
    expect(store.latestForScope("forget", "scope-a")).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Restart recovery
// ---------------------------------------------------------------------------

describe("DaemonJobStore.recoverOrphans", () => {
  test("marks another boot's active jobs interrupted and leaves everything else alone", () => {
    const db = memoryDb();
    const bootA = makeStore(db, { owner: "boot-a" });
    bootA.create(
      job({
        id: "a-running",
        kind: "enrich",
        status: "running",
        startedAt: tick(),
        progress: { enrichedEvidence: 7 },
      }),
    );
    bootA.create(job({ id: "a-queued", kind: "reembed", status: "queued" }));
    const completedAt = tick();
    bootA.create(
      job({
        id: "a-completed",
        kind: "ingest",
        status: "completed",
        lastStatus: "completed",
        finishedAt: completedAt,
        result: { evidenceIds: ["ev-1"] },
      }),
    );
    const abortedAt = tick();
    bootA.create(
      job({
        id: "a-aborted",
        kind: "forget",
        status: "aborted",
        lastStatus: "aborted",
        finishedAt: abortedAt,
        error: "operator aborted",
      }),
    );

    const bootB = makeStore(db, { owner: "boot-b" });
    bootB.create(
      job({
        id: "b-running",
        kind: "enrich",
        status: "running",
        startedAt: tick(),
      }),
    );

    const recoveryAt = clock;
    const recovered = bootB.recoverOrphans();

    expect(recovered).toBe(2);
    for (const id of ["a-running", "a-queued"]) {
      const record = bootB.get(id);
      expect(record?.status).toBe("interrupted");
      expect(record?.lastStatus).toBe("interrupted");
      expect(record?.finishedAt).toBe(recoveryAt);
      expect(record?.error).toBe("daemon restarted before job completed");
    }
    // A recovered job keeps its history: the failed attempt is still readable.
    expect(bootB.get("a-running")?.progress).toEqual({ enrichedEvidence: 7 });

    // Controls: the current boot's live job and both terminal rows are intact.
    expect(bootB.get("b-running")?.status).toBe("running");
    expect(bootB.get("b-running")?.finishedAt).toBeUndefined();
    expect(bootB.get("a-completed")?.status).toBe("completed");
    expect(bootB.get("a-completed")?.finishedAt).toBe(completedAt);
    expect(bootB.get("a-completed")?.result).toEqual({ evidenceIds: ["ev-1"] });
    expect(bootB.get("a-aborted")?.status).toBe("aborted");
    expect(bootB.get("a-aborted")?.finishedAt).toBe(abortedAt);
    expect(bootB.get("a-aborted")?.error).toBe("operator aborted");

    // Recovery is idempotent: a second pass finds nothing to interrupt.
    expect(bootB.recoverOrphans()).toBe(0);
  });

  test("defaults to the store's own owner and honours an explicit owner", () => {
    const db = memoryDb();
    const bootA = makeStore(db, { owner: "boot-a" });
    bootA.create(job({ id: "a-running", kind: "ingest", status: "running" }));
    const bootB = makeStore(db, { owner: "boot-b" });
    bootB.create(job({ id: "b-running", kind: "ingest", status: "running" }));

    expect(bootB.recoverOrphans()).toBe(1);
    expect(bootB.get("a-running")?.status).toBe("interrupted");
    expect(bootB.get("b-running")?.status).toBe("running");

    // Naming the current boot explicitly keeps its live rows: adopting
    // `boot-c` claims boot-b's unfinished run and leaves boot-c's own run
    // running.
    const bootC = makeStore(db, { owner: "boot-c" });
    bootC.create(job({ id: "c-running", kind: "ingest", status: "running" }));
    expect(bootC.recoverOrphans("boot-c")).toBe(1);
    expect(bootC.get("b-running")?.status).toBe("interrupted");
    expect(bootC.get("c-running")?.status).toBe("running");
  });

  test("is a clean no-op on an empty store", () => {
    const store = makeStore(memoryDb());
    expect(store.recoverOrphans()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Retention
// ---------------------------------------------------------------------------

describe("DaemonJobStore retention", () => {
  test("keeps the newest terminal rows per kind and never prunes active jobs", () => {
    const db = memoryDb();
    const store = makeStore(db, { maxHistoryPerKind: 3 });

    // Active work must survive every prune pass.
    store.create(job({ id: "run-0", status: "running" }));
    store.create(job({ id: "run-1", status: "running" }));
    store.create(job({ id: "queued-0", status: "queued" }));

    // Five completed ingest jobs, finished one after another.
    for (let index = 0; index < 5; index += 1) {
      store.create(job({ id: `done-${index}`, status: "running", startedAt: tick() }));
      store.update(`done-${index}`, {
        status: "completed",
        lastStatus: "completed",
        finishedAt: tick(),
      });
    }

    const terminal = ids(store.list({ kind: "ingest", status: "completed" }));
    expect(terminal).toEqual(["done-4", "done-3", "done-2"]);
    expect(count(db, "kind = ? AND status = 'completed'", "ingest")).toBe(3);
    expect(count(db, "status IN ('queued','running')")).toBe(3);
    expect(ids(store.list({ status: "running" }))).toEqual(["run-1", "run-0"]);
    expect(ids(store.list({ status: "queued" }))).toEqual(["queued-0"]);

    // Pruning is per kind: three completed enrich jobs are untouched.
    for (let index = 0; index < 3; index += 1) {
      store.create(job({ id: `enrich-done-${index}`, kind: "enrich", status: "running" }));
      store.update(`enrich-done-${index}`, {
        status: "completed",
        lastStatus: "completed",
        finishedAt: tick(),
      });
    }
    expect(count(db, "kind = ? AND status = 'completed'", "enrich")).toBe(3);
    expect(count(db, "status IN ('queued','running')")).toBe(3);

    // A fourth enrich completion prunes the oldest enrich row only.
    store.create(job({ id: "enrich-done-3", kind: "enrich", status: "running" }));
    store.update("enrich-done-3", {
      status: "completed",
      lastStatus: "completed",
      finishedAt: tick(),
    });
    expect(ids(store.list({ kind: "enrich", status: "completed" }))).toEqual([
      "enrich-done-3",
      "enrich-done-2",
      "enrich-done-1",
    ]);
    expect(count(db, "kind = ? AND status = 'completed'", "ingest")).toBe(3);
  });

  test("maxHistoryPerKind of zero keeps no terminal history but keeps active rows", () => {
    const db = memoryDb();
    const store = makeStore(db, { maxHistoryPerKind: 0 });
    store.create(job({ id: "active", status: "running" }));
    store.create(job({ id: "finished", status: "running" }));
    store.update("finished", { status: "failed", lastStatus: "failed", finishedAt: tick(), error: "boom" });

    expect(store.get("finished")).toBeUndefined();
    expect(store.get("active")?.status).toBe("running");
    expect(count(db, "1 = 1")).toBe(1);
  });

  test("recovery also respects the per-kind retention cap", () => {
    const db = memoryDb();
    const bootA = makeStore(db, { owner: "boot-a", maxHistoryPerKind: 1 });
    bootA.create(job({ id: "old-1", status: "running" }));
    bootA.create(job({ id: "old-2", status: "running" }));

    const bootB = makeStore(db, { owner: "boot-b", maxHistoryPerKind: 1 });
    expect(bootB.recoverOrphans()).toBe(2);
    expect(ids(bootB.list({ status: "interrupted" }))).toEqual(["old-2"]);
    expect(bootB.get("old-1")).toBeUndefined();
    expect(bootB.get("old-2")?.status).toBe("interrupted");
  });

  test("the default history cap is D4a's 64 terminal rows per kind", () => {
    const db = memoryDb();
    const store = makeStore(db);
    expect(DEFAULT_DAEMON_JOB_HISTORY).toBe(64);
    for (let index = 0; index < 70; index += 1) {
      store.create(job({ id: `job-${index}`, status: "running" }));
      store.update(`job-${index}`, {
        status: "completed",
        lastStatus: "completed",
        finishedAt: tick(),
      });
    }
    expect(count(db, "kind = ? AND status = 'completed'", "ingest")).toBe(64);
    expect(store.list({ kind: "ingest", status: "completed", limit: 1 })[0]?.id).toBe("job-69");
    expect(store.list({ kind: "ingest", status: "completed", limit: 64 })).toHaveLength(64);
  });
});

// ---------------------------------------------------------------------------
// Listing and scope isolation
// ---------------------------------------------------------------------------

describe("DaemonJobStore.list", () => {
  function seed(store: DaemonJobStore): void {
    store.create(job({ id: "a-ingest", kind: "ingest", scopeId: "scope-a", status: "running" }));
    store.create(job({ id: "a-enrich", kind: "enrich", scopeId: "scope-a", status: "completed" }));
    store.create(job({ id: "a-forget", kind: "forget", scopeId: "scope-a", status: "queued" }));
    store.create(job({ id: "b-ingest", kind: "ingest", scopeId: "scope-b", status: "running" }));
    store.create(job({ id: "b-reembed", kind: "reembed", scopeId: "scope-b", status: "failed" }));
  }

  test("filters by kind, status, single scope and allowlist", () => {
    const db = memoryDb();
    const store = makeStore(db);
    seed(store);

    expect(ids(store.list()).length).toBe(5);
    expect(ids(store.list({ kind: "ingest" }))).toEqual(["b-ingest", "a-ingest"]);
    expect(ids(store.list({ status: "running" }))).toEqual(["b-ingest", "a-ingest"]);
    expect(ids(store.list({ scopeId: "scope-a" }))).toEqual([
      "a-forget",
      "a-enrich",
      "a-ingest",
    ]);
    expect(ids(store.list({ scopeIds: ["scope-b"] }))).toEqual(["b-reembed", "b-ingest"]);
    expect(ids(store.list({ scopeIds: ["scope-a", "scope-b"], kind: "ingest" }))).toEqual([
      "b-ingest",
      "a-ingest",
    ]);
    expect(ids(store.list({ scopeIds: ["scope-a", "scope-b"], limit: 2 }))).toEqual([
      "b-reembed",
      "b-ingest",
    ]);
    expect(store.list({ scopeId: "scope-a", scopeIds: ["scope-b"] })).toEqual([]);
  });

  test("an empty allowlist sees nothing, never everything", () => {
    const store = makeStore(memoryDb());
    seed(store);
    expect(store.list({ scopeIds: [] })).toEqual([]);
    expect(store.list({ scopeIds: [], kind: "ingest" })).toEqual([]);
  });
});

describe("DaemonJobStore.activeSummary", () => {
  function seed(store: DaemonJobStore): void {
    store.create(job({ id: "a-run", kind: "enrich", scopeId: "scope-a", status: "running", startedAt: tick() }));
    store.create(job({ id: "a-queued", kind: "reembed", scopeId: "scope-a", status: "queued" }));
    store.create(job({ id: "a-interrupted", kind: "ingest", scopeId: "scope-a", status: "interrupted" }));
    store.create(job({ id: "b-run", kind: "forget", scopeId: "scope-b", status: "running", startedAt: tick() }));
    store.create(job({ id: "b-interrupted-1", kind: "ingest", scopeId: "scope-b", status: "interrupted" }));
    store.create(job({ id: "b-interrupted-2", kind: "ingest", scopeId: "scope-b", status: "interrupted" }));
    store.create(job({ id: "b-done", kind: "ingest", scopeId: "scope-b", status: "completed" }));
  }

  test("reports the active set and clipped interrupted history", () => {
    const store = makeStore(memoryDb());
    seed(store);

    const all = store.activeSummary();
    expect(all.busy).toBe(true);
    expect(all.running.map((item) => item.id).sort()).toEqual(["a-run", "b-run"]);
    expect(all.queued).toBe(1);
    expect(all.interrupted).toBe(3);
    expect(all.running.find((item) => item.id === "a-run")).toEqual({
      id: "a-run",
      kind: "enrich",
      scopeId: "scope-a",
      phase: undefined,
      startedAt: expect.any(Number),
      heartbeatAt: undefined,
    });
  });

  test("never leaks a foreign scope through the allowlist", () => {
    const store = makeStore(memoryDb());
    seed(store);

    const a = store.activeSummary(["scope-a"]);
    expect(a.busy).toBe(true);
    expect(a.running.map((item) => item.id)).toEqual(["a-run"]);
    expect(a.running.every((item) => item.scopeId === "scope-a")).toBe(true);
    expect(a.queued).toBe(1);
    expect(a.interrupted).toBe(1);

    const b = store.activeSummary(["scope-b"]);
    expect(b.running.map((item) => item.id)).toEqual(["b-run"]);
    expect(b.queued).toBe(0);
    expect(b.interrupted).toBe(2);

    // A tenant with no work must not inherit another tenant's `busy: true`.
    const outsider = store.activeSummary(["scope-c"]);
    expect(outsider).toEqual({ busy: false, running: [], queued: 0, interrupted: 0 });
    expect(store.activeSummary([])).toEqual({ busy: false, running: [], queued: 0, interrupted: 0 });
  });

  test("busy is false when only terminal history remains", () => {
    const store = makeStore(memoryDb());
    store.create(job({ id: "done", status: "completed", finishedAt: tick() }));
    store.create(job({ id: "interrupted", status: "interrupted", finishedAt: tick() }));
    const summary = store.activeSummary();
    expect(summary.busy).toBe(false);
    expect(summary.running).toEqual([]);
    expect(summary.queued).toBe(0);
    expect(summary.interrupted).toBe(1);
  });

  test("the active query rides the partial index", () => {
    const db = memoryDb();
    ensureDaemonJobsSchema(db);
    const plan = db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT id, kind, scope_id, phase, started_at, heartbeat_at FROM daemon_jobs WHERE status IN ('queued','running') AND status = 'running' ORDER BY created_at DESC, id DESC LIMIT 20",
      )
      .all<{ detail: string }>();
    expect(plan.some((row) => row.detail.includes("idx_daemon_jobs_active"))).toBe(true);
    expect(plan.some((row) => row.detail === "SCAN daemon_jobs")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Additive schema
// ---------------------------------------------------------------------------

describe("ensureDaemonJobsSchema", () => {
  test("is idempotent and creates only the operational table and its indexes", () => {
    const db = memoryDb();
    ensureDaemonJobsSchema(db);
    ensureDaemonJobsSchema(db);
    // A store construction re-runs the guard without touching the schema.
    makeStore(db);

    const columns = db
      .prepare("SELECT name FROM pragma_table_info('daemon_jobs') ORDER BY cid")
      .all<{ name: string }>()
      .map((row) => row.name);
    expect(columns).toEqual([
      "id",
      "kind",
      "scope_id",
      "status",
      "last_status",
      "phase",
      "request_json",
      "progress_json",
      "result_json",
      "error",
      "owner",
      "pid",
      "created_at",
      "started_at",
      "heartbeat_at",
      "finished_at",
    ]);

    const indexNames = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'daemon_jobs' AND name NOT LIKE 'sqlite_autoindex%' ORDER BY name",
      )
      .all<{ name: string }>()
      .map((row) => row.name);
    expect(indexNames).toEqual([
      "idx_daemon_jobs_active",
      "idx_daemon_jobs_kind_created",
      "idx_daemon_jobs_scope_created",
    ]);

    const activeIndex = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_daemon_jobs_active'")
      .get<{ sql: string }>();
    expect(activeIndex?.sql).toContain("WHERE status IN ('queued','running')");

    // Additive only: no core table is created by this DDL.
    const coreTables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('evidence','beliefs','tombstones')",
      )
      .all<{ name: string }>();
    expect(coreTables).toEqual([]);
  });
});
