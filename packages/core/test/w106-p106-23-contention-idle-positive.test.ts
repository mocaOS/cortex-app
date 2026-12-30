import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  generateKeypair,
  listLearningWorkOrderScopeIds,
  openDatabase,
  type DatabaseHandle,
  type PrincipalKeypair,
} from "../src/index.ts";

const NOW = Date.UTC(2026, 11, 29, 8, 0, 0);
const SCOPE_ID = "scope:p106-23-contention-idle";
const SENTINEL_CONTENT =
  "Contention fixture: the amber harbor ferry departs from pier nine at six fifteen.";

const dirs: string[] = [];
const engines: CortexEngine[] = [];
const handles: DatabaseHandle[] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      /* already closed by the reopen phase */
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

function track(engine: CortexEngine): CortexEngine {
  engines.push(engine);
  return engine;
}

function closeTracked(engine: CortexEngine): void {
  const index = engines.indexOf(engine);
  if (index >= 0) engines.splice(index, 1);
  engine.close();
}

function freshDbPath(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `cortex-w106-p106-23-${label}-`));
  dirs.push(dir);
  return join(dir, "cortex.sqlite");
}

function fileBytes(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function readSchemaVersion(db: DatabaseHandle): number {
  const row = db.prepare("PRAGMA schema_version").get<{ schema_version?: number }>();
  return Number(row?.schema_version ?? -1);
}

interface SqlTrace {
  ddl: string[];
  all: string[];
}

const DDL_PATTERN =
  /\b(?:CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|TRIGGER|VIEW)|ALTER\s+TABLE)\b/iu;

/**
 * Count every SQL string that reaches the handle, both through `exec()` and
 * through `prepare()` (the path `WriteGateway.run()` uses for lazy
 * `CREATE TABLE IF NOT EXISTS` statements). The methods are attached to the
 * live instance so every WeakSet per-handle guard still keys on the same
 * object the engine receives.
 */
function attachTrace(db: DatabaseHandle): SqlTrace {
  const trace: SqlTrace = { ddl: [], all: [] };
  const record = (sql: string): void => {
    trace.all.push(sql);
    if (DDL_PATTERN.test(sql)) trace.ddl.push(sql);
  };
  const origExec = db.exec.bind(db);
  const origPrepare = db.prepare.bind(db);
  (db as unknown as { exec: (sql: string) => void }).exec = (sql: string): void => {
    record(sql);
    origExec(sql);
  };
  (db as unknown as { prepare: typeof origPrepare }).prepare = origPrepare
    ? ((sql: string) => {
        record(sql);
        return origPrepare(sql);
      })
    : origPrepare;
  return trace;
}

const DROPPED_INDEXES = [
  "idx_beliefs_scope_contested",
  "idx_beliefs_scope_contradicts",
  "idx_relations_scope_predicate_ci",
  "idx_entities_scope_provenance",
  "idx_work_orders_scope_eligible",
  "idx_work_orders_scope_lease_expiry",
  "idx_work_orders_scope_effect_key",
] as const;

const DROPPED_TABLES = [
  "projected_code_entities",
  "projected_code_edges",
  "sentence_pair_stats",
  "verify_checkpoints",
  "living_brief_state",
  "living_brief_orders",
  "entity_aliases",
  "enrichment_state",
] as const;

const REQUIRED_AFTER_UPGRADE = [
  "index:idx_beliefs_scope_contested",
  "index:idx_beliefs_scope_contradicts",
  "index:idx_relations_scope_predicate_ci",
  "index:idx_entities_scope_provenance",
  "index:idx_work_orders_scope_eligible",
  "index:idx_work_orders_scope_lease_expiry",
  "index:idx_work_orders_scope_effect_key",
  "table:projected_code_entities",
  "table:projected_code_edges",
  "table:sentence_pair_stats",
  "table:verify_checkpoints",
  "table:living_brief_state",
  "table:living_brief_orders",
  "table:entity_aliases",
  "table:enrichment_state",
] as const;

function schemaObjects(db: DatabaseHandle): Set<string> {
  const rows = db
    .prepare("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'")
    .all<{ type: string; name: string }>();
  return new Set(rows.map((row) => `${row.type}:${row.name}`));
}

function assertUpgraded(db: DatabaseHandle): void {
  const present = schemaObjects(db);
  const missing = REQUIRED_AFTER_UPGRADE.filter((key) => !present.has(key));
  expect(missing).toEqual([]);
}

async function createPopulatedLegacyStore(
  dbPath: string,
): Promise<{ human: PrincipalKeypair; evidenceId: string; legacySchemaVersion: number }> {
  const writer = track(new CortexEngine({ dbPath, now: () => NOW }));
  const human = generateKeypair("human:w106-p106-23", "human");
  writer.registerPrincipal(human);
  writer.createScope(
    { id: SCOPE_ID, name: "w106 contention idle positive", kind: "team" },
    human,
  );
  const evidence = await writer.recordEvidence(
    {
      scopeId: SCOPE_ID,
      evidenceId: "ev-w106-p106-23-sentinel",
      content: SENTINEL_CONTENT,
      sourceUri: "cortex://w106/p106-23/sentinel",
      validAt: NOW - 60_000,
      recordedAt: NOW - 60_000,
      retrievedAt: NOW - 60_000,
      cryptoShred: false,
    },
    human,
  );
  closeTracked(writer);

  // Turn the fresh file into a pre-Wave-106 shape: remove additive objects a
  // legacy build lacked, and clear every plausible persistent schema-version
  // marker so the next handle initialization must upgrade once.
  let legacySchemaVersion = -1;
  const raw = new Database(dbPath);
  try {
    raw.exec("PRAGMA busy_timeout = 5000");
    for (const indexName of DROPPED_INDEXES) {
      raw.exec(`DROP INDEX IF EXISTS ${indexName}`);
    }
    for (const tableName of DROPPED_TABLES) {
      raw.exec(`DROP TABLE IF EXISTS ${tableName}`);
    }
    const markerNames = (
      raw
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND (name LIKE '%schema%' OR name LIKE '%migration%' OR name LIKE '%version%' OR name LIKE '%meta%')",
        )
        .all() as Array<{ name: string }>
    ).map((row) => row.name);
    for (const name of markerNames) {
      raw.exec(`DROP TABLE IF EXISTS "${name.replace(/"/gu, '""')}"`);
    }
    raw.exec("PRAGMA user_version = 0");
    raw.exec("PRAGMA application_id = 0");
    raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const row = raw.prepare("PRAGMA schema_version").get() as { schema_version?: number };
    legacySchemaVersion = Number(row?.schema_version ?? -1);
  } finally {
    raw.close();
  }
  return { human, evidenceId: evidence.id, legacySchemaVersion };
}

async function runIdleTicks(
  engine: CortexEngine,
  human: PrincipalKeypair,
  scopeId: string,
  rounds = 5,
): Promise<void> {
  for (let round = 0; round < rounds; round += 1) {
    // /health-shaped read tick: zero-syscall telemetry getters plus bounded
    // read-only projections.
    engine.getStartupPhaseTimings();
    engine.db.busyMetrics?.();
    engine.writeGateway.operationalCounters();
    engine.listScopes();
    engine.listEvidence(scopeId);

    // /v1/jobs-shaped read tick.
    engine.listWorkOrders(scopeId);
    engine.listEligibleWorkOrders(scopeId, 25);
    const page = listLearningWorkOrderScopeIds(engine, { limit: 16 });
    expect(page.scopeIds).toEqual([]);

    // Idle drain tick: no eligible learning work, so nothing may be processed
    // or lazily materialized.
    const drained = await engine.drainLearningIntents(scopeId, 25, human);
    expect(drained.processed).toBe(0);
    expect(drained.completed).toEqual([]);
    expect(drained.failed).toEqual([]);
  }
}

interface ContentionTimings {
  statementMs: number;
  waitMs: number;
  walMs: number;
  buildMs: number;
  searchMs: number;
  source: string;
}

const TIMING_ALIASES: Record<
  "statementMs" | "waitMs" | "walMs" | "buildMs" | "searchMs",
  readonly string[]
> = {
  statementMs: [
    "statementMs",
    "statementsMs",
    "sqliteStatementMs",
    "sqlStatementMs",
    "statementTimeMs",
    "sqlMs",
  ],
  waitMs: [
    "waitMs",
    "lockWaitMs",
    "busyWaitMs",
    "sqliteWaitMs",
    "waitTimeMs",
    "busyMs",
  ],
  walMs: ["walMs", "walTimeMs", "walWriteMs", "checkpointMs", "walCommitMs"],
  buildMs: ["buildMs", "indexBuildMs", "buildTimeMs", "ftsBuildMs"],
  searchMs: ["searchMs", "searchTimeMs", "queryMs", "retrievalMs", "recallMs"],
};

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z]/gu, "");
}

function extractNumber(
  value: unknown,
  aliases: readonly string[],
  seen = new WeakSet<object>(),
  depth = 0,
): number | undefined {
  if (value === null || typeof value !== "object" || depth > 3) return undefined;
  if (seen.has(value)) return undefined;
  seen.add(value);
  const record = value as Record<string, unknown>;
  const wanted = new Set(aliases.map(normalizeKey));
  for (const [key, entry] of Object.entries(record)) {
    if (
      typeof entry === "number" &&
      Number.isFinite(entry) &&
      (aliases.includes(key) || wanted.has(normalizeKey(key)))
    ) {
      return entry;
    }
  }
  for (const entry of Object.values(record)) {
    if (entry !== null && typeof entry === "object") {
      const nested = extractNumber(entry, aliases, seen, depth + 1);
      if (nested !== undefined) return nested;
    }
  }
  return undefined;
}

/**
 * Discover the additive contention-timing surface without pinning one method
 * spelling. The preferred contract is `engine.getContentionTimings()` with
 * `statementMs`, `waitMs`, `walMs`, `buildMs`, `searchMs` (plus optional
 * `queueMs`); getters on the handle and the extended startup timing object
 * are accepted as equivalent homes.
 */
function readContentionTimings(engine: CortexEngine): ContentionTimings {
  const candidates: Array<{ source: string; value: unknown }> = [];
  const collect = (owner: unknown, label: string): void => {
    if (owner === null || typeof owner !== "object") return;
    const record = owner as Record<string, unknown>;
    const names = [
      "getContentionTimings",
      "contentionTimings",
      "getContentionTelemetry",
      "contentionTelemetry",
      "getStorageTimings",
      "storageTimings",
      "getTimingBreakdown",
      "timingBreakdown",
    ];
    for (const name of names) {
      const member = record[name];
      if (typeof member === "function") {
        try {
          const result = (member as () => unknown).call(owner);
          if (result !== null && typeof result === "object") {
            candidates.push({ source: `${label}.${name}()`, value: result });
          }
        } catch {
          /* probe the next spelling */
        }
      } else if (member !== null && typeof member === "object") {
        candidates.push({ source: `${label}.${name}`, value: member });
      }
    }
  };
  collect(engine, "engine");
  collect(engine.db, "db");
  try {
    candidates.push({
      source: "engine.getStartupPhaseTimings()",
      value: engine.getStartupPhaseTimings(),
    });
  } catch {
    /* optional candidate */
  }

  const resolved: Partial<Record<keyof typeof TIMING_ALIASES, number>> = {};
  const sources: string[] = [];
  for (const key of Object.keys(TIMING_ALIASES) as Array<keyof typeof TIMING_ALIASES>) {
    for (const candidate of candidates) {
      const found = extractNumber(candidate.value, TIMING_ALIASES[key]);
      if (found !== undefined) {
        resolved[key] = found;
        sources.push(`${key}<-${candidate.source}`);
        break;
      }
    }
  }
  const missing = (Object.keys(TIMING_ALIASES) as Array<keyof typeof TIMING_ALIASES>).filter(
    (key) => resolved[key] === undefined,
  );
  if (missing.length > 0) {
    throw new Error(
      `contention timings must attribute statement/wait/WAL/build/search separately; missing ${missing.join(", ")}`,
    );
  }
  return {
    statementMs: resolved.statementMs as number,
    waitMs: resolved.waitMs as number,
    walMs: resolved.walMs as number,
    buildMs: resolved.buildMs as number,
    searchMs: resolved.searchMs as number,
    source: sources.join("; "),
  };
}

function assertFiniteNonNegative(timings: ContentionTimings): void {
  for (const key of ["statementMs", "waitMs", "walMs", "buildMs", "searchMs"] as const) {
    const value = timings[key];
    expect(Number.isFinite(value)).toBe(true);
    expect(value).toBeGreaterThanOrEqual(0);
  }
}

describe("w106 p106-23 contention idle positive control", () => {
  test("reopened pre-Wave-106 store upgrades once during initialization and repeated idle health/jobs/drain ticks issue zero DDL and zero WAL growth", async () => {
    const dbPath = freshDbPath("idle");
    const { human, legacySchemaVersion } = await createPopulatedLegacyStore(dbPath);

    // ---- first reopen: old schema upgrades during handle initialization ----
    const db1 = openDatabase(dbPath);
    const trace1 = attachTrace(db1);
    const engine1 = track(new CortexEngine({ db: db1, now: () => NOW }));
    const upgradedSchemaVersion = readSchemaVersion(db1);
    expect(upgradedSchemaVersion).toBeGreaterThan(legacySchemaVersion);
    assertUpgraded(db1);
    expect(engine1.listEvidence(SCOPE_ID).map((row) => row.content)).toEqual([
      SENTINEL_CONTENT,
    ]);
    // The upgrade DDL must have fired during handle initialization (whether
    // inside openDatabase() or the engine constructor): the SQLite schema
    // version advances now, and stays fixed across a later idle reopen.

    // Quiesce WAL and counters before measuring idle ticks.
    engine1.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const baselineWal = fileBytes(`${dbPath}-wal`);
    const baselineMain = fileBytes(dbPath);
    const baselineMetrics = engine1.db.busyMetrics?.();
    trace1.ddl.length = 0;
    trace1.all.length = 0;

    await runIdleTicks(engine1, human, SCOPE_ID, 5);

    // Zero redundant DDL statements on idle health/jobs/drain ticks.
    expect(trace1.ddl).toEqual([]);
    expect(
      trace1.all.filter((sql) => DDL_PATTERN.test(sql)),
    ).toEqual([]);
    // Zero idle WAL growth (and no main-file growth from lazy schema work).
    const afterIdleWal = fileBytes(`${dbPath}-wal`);
    expect(afterIdleWal).toBe(baselineWal);
    expect(fileBytes(dbPath)).toBe(baselineMain);
    // No idle write may slip into the observation loop.
    if (baselineMetrics) {
      expect(engine1.db.busyMetrics?.().totalWrites).toBe(baselineMetrics.totalWrites);
    }
    const integrity = db1
      .prepare("PRAGMA integrity_check")
      .all<{ integrity_check: string }>()
      .map((row) => row.integrity_check);
    expect(integrity).toEqual(["ok"]);
    expect(db1.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

    // ---- second reopen: upgrade persisted, no repeat during idle ticks ----
    closeTracked(engine1);
    const db2 = openDatabase(dbPath);
    const trace2 = attachTrace(db2);
    const engine2 = track(new CortexEngine({ db: db2, now: () => NOW }));
    expect(readSchemaVersion(db2)).toBe(upgradedSchemaVersion);
    assertUpgraded(db2);
    expect(engine2.listEvidence(SCOPE_ID).map((row) => row.content)).toEqual([
      SENTINEL_CONTENT,
    ]);
    engine2.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const reopenWal = fileBytes(`${dbPath}-wal`);
    trace2.ddl.length = 0;
    trace2.all.length = 0;

    await runIdleTicks(engine2, human, SCOPE_ID, 2);

    expect(trace2.ddl).toEqual([]);
    expect(fileBytes(`${dbPath}-wal`)).toBe(reopenWal);
  });

  test("contention timings attribute statement, lock wait, WAL, build and search separately", async () => {
    const dbPath = freshDbPath("timings");
    const engine = track(new CortexEngine({ dbPath, now: () => NOW }));
    const human = generateKeypair("human:w106-p106-23-timing", "human");
    engine.registerPrincipal(human);
    engine.createScope(
      { id: SCOPE_ID, name: "w106 contention timing positive", kind: "team" },
      human,
    );
    await engine.recordEvidence(
      {
        scopeId: SCOPE_ID,
        evidenceId: "ev-w106-p106-23-timing-seed",
        content: SENTINEL_CONTENT,
        sourceUri: "cortex://w106/p106-23/timing-seed",
      },
      human,
    );
    // Warm the recall caches once so the measured search below is warm work,
    // not an ambient first-build.
    await engine.recall({ scopeId: SCOPE_ID, query: "amber harbor ferry pier nine", k: 3 });
    engine.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");

    const base = readContentionTimings(engine);
    assertFiniteNonNegative(base);

    // 1. SQLite statement attribution: direct SELECT statements advance
    // statementMs only.
    const beforeStatements = readContentionTimings(engine);
    for (let probe = 0; probe < 20; probe += 1) {
      expect(engine.writeGateway.get<{ one: number }>("SELECT 1 AS one")).toEqual({ one: 1 });
    }
    const afterStatements = readContentionTimings(engine);
    expect(afterStatements.statementMs).toBeGreaterThan(beforeStatements.statementMs);
    expect(afterStatements.searchMs).toBe(beforeStatements.searchMs);
    expect(afterStatements.buildMs).toBe(beforeStatements.buildMs);
    expect(afterStatements.waitMs).toBe(beforeStatements.waitMs);
    expect(afterStatements.walMs).toBe(beforeStatements.walMs);

    // 2. Search attribution: warm recalls advance searchMs without charging
    // buildMs again, proving the two are separately attributed.
    const beforeSearch = readContentionTimings(engine);
    for (let probe = 0; probe < 2; probe += 1) {
      await engine.recall({ scopeId: SCOPE_ID, query: "amber harbor ferry pier nine", k: 3 });
    }
    const afterSearch = readContentionTimings(engine);
    expect(afterSearch.searchMs).toBeGreaterThan(beforeSearch.searchMs);
    expect(afterSearch.buildMs).toBe(beforeSearch.buildMs);
    expect(afterSearch.waitMs).toBe(beforeSearch.waitMs);
    expect(afterSearch.statementMs).toBeGreaterThan(beforeSearch.statementMs);

    // 3. WAL attribution: committed writes plus a checkpoint advance walMs
    // and grow the WAL file; no search/build/wait work is charged.
    const beforeWal = readContentionTimings(engine);
    for (let index = 0; index < 3; index += 1) {
      await engine.recordEvidence(
        {
          scopeId: SCOPE_ID,
          evidenceId: `ev-w106-p106-23-wal-${index}`,
          content: `WAL attribution probe ${index}: the amber harbor ferry departs at six fifteen.`,
          sourceUri: `cortex://w106/p106-23/wal-${index}`,
        },
        human,
      );
    }
    engine.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const afterWal = readContentionTimings(engine);
    expect(afterWal.walMs).toBeGreaterThan(beforeWal.walMs);
    expect(afterWal.searchMs).toBe(beforeWal.searchMs);
    expect(afterWal.buildMs).toBe(beforeWal.buildMs);
    expect(afterWal.waitMs).toBe(beforeWal.waitMs);
    expect(afterWal.statementMs).toBeGreaterThan(beforeWal.statementMs);

    // 4. Lock-wait attribution: a held write lock with a short busy timeout
    // records waitMs > 0 while search/build stay flat, and the busy error is
    // still rethrown verbatim.
    const blocker = openDatabase(dbPath);
    handles.push(blocker);
    engine.db.exec("PRAGMA busy_timeout = 40");
    try {
      blocker.exec("BEGIN IMMEDIATE");
      const beforeWait = readContentionTimings(engine);
      let busyError: unknown;
      try {
        await engine.recordEvidence(
          {
            scopeId: SCOPE_ID,
            evidenceId: "ev-w106-p106-23-blocked",
            content: "Blocked contention probe: the amber harbor ferry waits at six fifteen.",
            sourceUri: "cortex://w106/p106-23/blocked",
          },
          human,
        );
      } catch (error) {
        busyError = error;
      }
      expect(busyError).toBeInstanceOf(Error);
      expect((busyError as Error).message).toMatch(/SQLITE_BUSY|database is locked/iu);
      const afterWait = readContentionTimings(engine);
      expect(afterWait.waitMs).toBeGreaterThan(beforeWait.waitMs);
      expect(afterWait.searchMs).toBe(beforeWait.searchMs);
      expect(afterWait.buildMs).toBe(beforeWait.buildMs);
      expect(afterWait.statementMs).toBeGreaterThanOrEqual(beforeWait.statementMs);
      expect(afterWait.walMs).toBeGreaterThanOrEqual(beforeWait.walMs);
    } finally {
      try {
        blocker.exec("ROLLBACK");
      } catch {
        /* lock may already be released */
      }
      engine.db.exec("PRAGMA busy_timeout = 5000");
    }

    // 5. Reading the timing getter is zero-syscall / zero-SQL, like the
    // existing operational counters.
    const seen: string[] = [];
    const db = engine.db;
    const originalPrepare = db.prepare.bind(db);
    (db as unknown as { prepare: typeof originalPrepare }).prepare = (sql: string) => {
      seen.push(sql);
      return originalPrepare(sql);
    };
    try {
      for (let probe = 0; probe < 20; probe += 1) {
        assertFiniteNonNegative(readContentionTimings(engine));
      }
    } finally {
      (db as unknown as { prepare: typeof originalPrepare }).prepare = originalPrepare;
    }
    expect(seen).toEqual([]);

    // The failed contention write left the store usable.
    const recovered = await engine.recordEvidence(
      {
        scopeId: SCOPE_ID,
        evidenceId: "ev-w106-p106-23-recovered",
        content: "Recovered contention probe: the amber harbor ferry resumes at six fifteen.",
        sourceUri: "cortex://w106/p106-23/recovered",
      },
      human,
    );
    expect(recovered.id).toBe("ev-w106-p106-23-recovered");
  });
});
