/**
 * Shared per-(scope, table) change epochs (Wave P1).
 *
 * `scope_change_epochs` is bumped transactionally by SQLite triggers owned by
 * the schema-initialisation site of each tracked table:
 *
 *  - `WriteGateway.initSchema` (gateway.ts): evidence, beliefs, entities,
 *    vectors, relations;
 *  - `ensureEnrichmentSchema` (enrichment-store.ts): entity_aliases,
 *    enrichment_state, community_summaries, evidence_context, triple_vectors,
 *    synonym_edges;
 *  - `ensureVisionSchema` (vision-store.ts): vision_images.
 *
 * Every tracked table carries four triggers: `_ins`, `_upd`, `_del` and an
 * additive `_upd_old` (`AFTER UPDATE OF scope_id WHEN OLD.scope_id IS NOT
 * NEW.scope_id`) so a scope move invalidates BOTH the old and the new scope.
 * The `_upd_old` trigger is deliberately additive: `CREATE TRIGGER IF NOT
 * EXISTS` never replaces a pre-existing `_upd` trigger on a legacy database, so
 * the old side of a move must come from its own trigger.
 *
 * Readers validate freshness with {@link readScopeEpochTuple}: one
 * `PRAGMA data_version` (external connection commits), one `PRAGMA
 * schema_version` (DDL), and ONE indexed lookup on the
 * `scope_change_epochs (scope_id, table_name)` primary key. The tuple is
 * deterministic — never a maximum across tables — so a write to scope A never
 * invalidates a warm cache for scope B.
 *
 * Honesty rule: if any requested table exists WITHOUT the complete epoch
 * trigger set (a legacy database opened without running its schema init), the
 * reader returns `null` and every caller falls back to authoritative uncached
 * SQL instead of trusting a stale cache. Reads only ever use `db.prepare`, so
 * wrapper handles without `exec` work and no DDL runs on a GET path.
 */

import { bindParams, ensureSchemaOnce, schemaObjectsPresent, type DatabaseHandle } from "./sqlite.ts";

/** Tables the document / coverage projection depends on. */
export const DOCUMENT_EPOCH_TABLES: readonly string[] = [
  "evidence",
  "enrichment_state",
  "vectors",
  "vision_images",
];

/** Tables the scope enrichment status aggregate depends on. */
export const ENRICHMENT_COUNT_EPOCH_TABLES: readonly string[] = [
  "evidence",
  "enrichment_state",
  "vectors",
  "vision_images",
  "entities",
  "relations",
  "community_summaries",
  "evidence_context",
  "triple_vectors",
  "synonym_edges",
];

export const SCOPE_CHANGE_EPOCHS_DDL = `CREATE TABLE IF NOT EXISTS scope_change_epochs (
  scope_id TEXT NOT NULL,
  table_name TEXT NOT NULL,
  epoch INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope_id, table_name)
);`;

function bumpStatement(table: string, scopeExpr: string): string {
  return `INSERT INTO scope_change_epochs (scope_id, table_name, epoch)
  VALUES (${scopeExpr}, '${table}', 1)
  ON CONFLICT(scope_id, table_name) DO UPDATE SET epoch = epoch + 1;`;
}

/** The four triggers for one tracked table (all additive `IF NOT EXISTS`). */
export function scopeEpochTriggerSqlForTable(table: string): string {
  return `
CREATE TRIGGER IF NOT EXISTS trg_scope_epoch_${table}_ins
AFTER INSERT ON ${table} BEGIN
  ${bumpStatement(table, "NEW.scope_id")}
END;
CREATE TRIGGER IF NOT EXISTS trg_scope_epoch_${table}_upd
AFTER UPDATE ON ${table} BEGIN
  ${bumpStatement(table, "NEW.scope_id")}
END;
CREATE TRIGGER IF NOT EXISTS trg_scope_epoch_${table}_del
AFTER DELETE ON ${table} BEGIN
  ${bumpStatement(table, "OLD.scope_id")}
END;
CREATE TRIGGER IF NOT EXISTS trg_scope_epoch_${table}_upd_old
AFTER UPDATE OF scope_id ON ${table}
WHEN OLD.scope_id IS NOT NEW.scope_id
BEGIN
  ${bumpStatement(table, "OLD.scope_id")}
END;`;
}

/**
 * Installs the epoch table and the four triggers for each existing tracked
 * table. Call ONLY from a schema-initialisation (write-path) site — never from
 * a read. Idempotent: when every required trigger already exists only the two
 * small `sqlite_master` probes run, no DDL.
 */
export function ensureScopeEpochTriggers(
  db: DatabaseHandle,
  tables: readonly string[],
): void {
  const existingTables = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all<{ name: string }>()
      .map((row) => row.name),
  );
  const existingTriggers = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'")
      .all<{ name: string }>()
      .map((row) => row.name),
  );
  const statements: string[] = [];
  if (!existingTables.has("scope_change_epochs")) {
    statements.push(SCOPE_CHANGE_EPOCHS_DDL);
  }
  for (const table of new Set(tables)) {
    if (!existingTables.has(table)) continue;
    const required = [
      `trg_scope_epoch_${table}_ins`,
      `trg_scope_epoch_${table}_upd`,
      `trg_scope_epoch_${table}_del`,
      `trg_scope_epoch_${table}_upd_old`,
    ];
    if (required.every((name) => existingTriggers.has(name))) continue;
    statements.push(scopeEpochTriggerSqlForTable(table));
  }
  if (statements.length > 0) db.exec(statements.join("\n"));
}

/**
 * Trigger-name alternatives per table. `entity_aliases` had earlier Wave 5
 * triggers named `trg_scope_epoch_aliases_*`, which bump the same
 * `('entity_aliases')` epoch row; both spellings are accepted as coverage for
 * the pre-existing three, while the scope-move-safe `_upd_old` is always
 * required in its canonical form.
 */
function requiredTriggerAlternatives(table: string): string[][] {
  if (table === "entity_aliases") {
    return [
      ["trg_scope_epoch_entity_aliases_ins", "trg_scope_epoch_aliases_ins"],
      ["trg_scope_epoch_entity_aliases_upd", "trg_scope_epoch_aliases_upd"],
      ["trg_scope_epoch_entity_aliases_del", "trg_scope_epoch_aliases_del"],
      ["trg_scope_epoch_entity_aliases_upd_old"],
    ];
  }
  return [
    [`trg_scope_epoch_${table}_ins`],
    [`trg_scope_epoch_${table}_upd`],
    [`trg_scope_epoch_${table}_del`],
    [`trg_scope_epoch_${table}_upd_old`],
  ];
}

interface HandleCoverageState {
  schemaVersion: number;
  covered: Set<string>;
}

const COVERAGE_STATE = new WeakMap<DatabaseHandle, HandleCoverageState>();

function coverageStateFor(db: DatabaseHandle, schemaVersion: number): HandleCoverageState {
  let state = COVERAGE_STATE.get(db);
  if (!state) {
    state = { schemaVersion, covered: new Set() };
    COVERAGE_STATE.set(db, state);
  } else if (state.schemaVersion !== schemaVersion) {
    // DDL happened (a trigger dropped or a table created): re-probe honestly.
    state.schemaVersion = schemaVersion;
    state.covered.clear();
  }
  return state;
}

function triggerBodyCoversEpochs(sql: string | null | undefined): boolean {
  if (typeof sql !== "string" || sql.length === 0) return false;
  return (
    /scope_change_epochs/iu.test(sql) &&
    /epoch\s*=\s*epoch\s*\+\s*1/iu.test(sql)
  );
}

function probeTableState(
  db: DatabaseHandle,
  table: string,
  covered: Set<string>,
): "absent" | "covered" | "uncovered" {
  if (covered.has(table)) return "covered";
  const tableRow = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get<{ name: string }>(table);
  if (!tableRow) return "absent";
  const triggers = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?")
    .all<{ name: string; sql: string | null }>(table);
  const triggerSql = new Map(triggers.map((row) => [row.name, row.sql]));
  const complete = requiredTriggerAlternatives(table).every((alternatives) =>
    alternatives.some((name) => triggerBodyCoversEpochs(triggerSql.get(name))),
  );
  if (!complete) return "uncovered";
  covered.add(table);
  return "covered";
}

function readPragmaInt(db: DatabaseHandle, pragma: string): number {
  const row = db.prepare(`PRAGMA ${pragma}`).get<Record<string, unknown>>();
  if (!row) return 0;
  const direct = row[pragma];
  if (direct !== undefined) return Number(direct);
  const values = Object.values(row);
  return values.length > 0 ? Number(values[0] ?? 0) : 0;
}

/**
 * O(1)-validated freshness tuple for one `(db, scope)` over `tables`.
 *
 * Returns a deterministic string
 * `dataVersion|schemaVersion:schemaFlags|t1=e1,t2=e2,...` (absent tables are
 * marked `t=absent` so a late-created table moves the tuple), or `null` when
 * any requested existing table lacks complete epoch triggers, the epoch table
 * is missing, or the handle cannot answer a pragma — in all of those cases the
 * caller must answer from authoritative uncached SQL.
 *
 * Reads use ONLY `db.prepare` (never `exec`), and a positively covered table is
 * memoized per handle until `PRAGMA schema_version` moves.
 */
export function readScopeEpochTuple(
  db: DatabaseHandle,
  scopeId: string,
  tables: readonly string[],
  schemaFlags = "",
): string | null {
  try {
    const dataVersion = readPragmaInt(db, "data_version");
    const schemaVersion = readPragmaInt(db, "schema_version");
    const state = coverageStateFor(db, schemaVersion);

    const unique = [...new Set(tables)].sort();
    const present: string[] = [];
    const states = new Map<string, "present" | "absent">();
    for (const table of unique) {
      const stateName = probeTableState(db, table, state.covered);
      if (stateName === "uncovered") return null;
      if (stateName === "covered") {
        present.push(table);
        states.set(table, "present");
      } else {
        states.set(table, "absent");
      }
    }

    const epochs = new Map<string, number>();
    if (present.length > 0) {
      const placeholders = present.map(() => "?").join(", ");
      const rows = db
        .prepare(
          `SELECT table_name, epoch FROM scope_change_epochs
            WHERE scope_id = ? AND table_name IN (${placeholders})`,
        )
        .all<{ table_name: string; epoch: number | bigint }>(
          ...bindParams([scopeId, ...present]),
        );
      for (const row of rows) {
        epochs.set(row.table_name, Number(row.epoch ?? 0));
      }
    }

    const parts = unique.map((table) =>
      states.get(table) === "present" ? `${table}=${epochs.get(table) ?? 0}` : `${table}=absent`,
    );
    return `${dataVersion}|${schemaVersion}:${schemaFlags}|${parts.join(",")}`;
  } catch {
    return null;
  }
}

// ---- Wave 106: evidence-based vector coverage markers/generations ----

export const VECTOR_COVERAGE_SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS vector_index_generations (
  scope_id TEXT PRIMARY KEY,
  generation INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS vector_index_coverage_markers (
  scope_id TEXT PRIMARY KEY,
  generation TEXT NOT NULL,
  vectors_epoch INTEGER NOT NULL,
  evidence_epoch INTEGER NOT NULL,
  beliefs_epoch INTEGER NOT NULL,
  seq INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);
`;

export interface VectorCoverageMarker {
  scopeId: string;
  generation: string;
  vectorsEpoch: number;
  evidenceEpoch: number;
  beliefsEpoch: number;
  seq: number;
  updatedAt: number;
}

export interface VectorCoverageSnapshot {
  scopeId: string;
  generation: string;
  dataVersion: number;
  schemaVersion: number;
  epochsComplete: boolean;
  epochs: { vectors: number; evidence: number; beliefs: number };
  marker: VectorCoverageMarker | null;
}

export function ensureVectorCoverageSchema(db: DatabaseHandle): void {
  ensureSchemaOnce(
    db,
    "scope-epochs:vector-coverage",
    () =>
      schemaObjectsPresent(db, [
        "vector_index_generations",
        "vector_index_coverage_markers",
      ]),
    () => db.exec(VECTOR_COVERAGE_SCHEMA_DDL),
  );
}

export function readVectorIndexGeneration(db: DatabaseHandle, scopeId: string): string {
  try {
    const local = db
      .prepare("SELECT generation FROM vector_index_generations WHERE scope_id = ?")
      .get<{ generation: number | bigint }>(scopeId);
    const global = db
      .prepare("SELECT generation FROM vector_index_generations WHERE scope_id = '*'")
      .get<{ generation: number | bigint }>();
    return `${Number(global?.generation ?? 0)}:${Number(local?.generation ?? 0)}`;
  } catch {
    return "0:0";
  }
}

export function bumpVectorIndexGeneration(
  db: DatabaseHandle,
  scopeId: string,
  now: number,
): string {
  db.prepare(
    `INSERT INTO vector_index_generations (scope_id, generation, updated_at)
     VALUES (?, 1, ?)
     ON CONFLICT(scope_id) DO UPDATE SET
       generation = generation + 1,
       updated_at = excluded.updated_at`,
  ).run(scopeId, now);
  try {
    db.prepare("DELETE FROM vector_index_coverage_markers WHERE scope_id = ?").run(scopeId);
  } catch {
    // Marker table may not exist on a legacy read-only handle.
  }
  return readVectorIndexGeneration(db, scopeId);
}

export function readVectorCoverageMarker(
  db: DatabaseHandle,
  scopeId: string,
): VectorCoverageMarker | null {
  try {
    const row = db
      .prepare(
        `SELECT scope_id, generation, vectors_epoch, evidence_epoch, beliefs_epoch, seq, updated_at
           FROM vector_index_coverage_markers WHERE scope_id = ?`,
      )
      .get<Record<string, unknown>>(scopeId);
    if (!row) return null;
    return {
      scopeId: String(row["scope_id"] ?? scopeId),
      generation: String(row["generation"] ?? "0:0"),
      vectorsEpoch: Number(row["vectors_epoch"] ?? 0),
      evidenceEpoch: Number(row["evidence_epoch"] ?? 0),
      beliefsEpoch: Number(row["beliefs_epoch"] ?? 0),
      seq: Number(row["seq"] ?? 0),
      updatedAt: Number(row["updated_at"] ?? 0),
    };
  } catch {
    return null;
  }
}

export function upsertVectorCoverageMarker(
  db: DatabaseHandle,
  marker: Omit<VectorCoverageMarker, "seq">,
): void {
  db.prepare(
    `INSERT INTO vector_index_coverage_markers
       (scope_id, generation, vectors_epoch, evidence_epoch, beliefs_epoch, seq, updated_at)
     VALUES (?, ?, ?, ?, ?, 1, ?)
     ON CONFLICT(scope_id) DO UPDATE SET
       generation = excluded.generation,
       vectors_epoch = excluded.vectors_epoch,
       evidence_epoch = excluded.evidence_epoch,
       beliefs_epoch = excluded.beliefs_epoch,
       seq = vector_index_coverage_markers.seq + 1,
       updated_at = excluded.updated_at`,
  ).run(
    marker.scopeId,
    marker.generation,
    marker.vectorsEpoch,
    marker.evidenceEpoch,
    marker.beliefsEpoch,
    marker.updatedAt,
  );
}

export function deleteVectorCoverageMarker(db: DatabaseHandle, scopeId?: string): void {
  try {
    if (scopeId === undefined) {
      db.prepare("DELETE FROM vector_index_coverage_markers").run();
    } else {
      db.prepare("DELETE FROM vector_index_coverage_markers WHERE scope_id = ?").run(scopeId);
    }
  } catch {
    // Marker table may be absent on legacy handles.
  }
}

export function readVectorCoverageSnapshot(
  db: DatabaseHandle,
  scopeId: string,
): VectorCoverageSnapshot {
  const tuple = readScopeEpochTuple(
    db,
    scopeId,
    ["vectors", "evidence", "beliefs"],
    "vector-coverage",
  );
  const dataVersion = readPragmaInt(db, "data_version");
  const schemaVersion = readPragmaInt(db, "schema_version");
  const epochs = { vectors: 0, evidence: 0, beliefs: 0 };
  try {
    for (const row of db
      .prepare(
        `SELECT table_name, epoch FROM scope_change_epochs
          WHERE scope_id = ? AND table_name IN ('vectors','evidence','beliefs')`,
      )
      .all<{ table_name: string; epoch: number | bigint }>(scopeId)) {
      if (row.table_name === "vectors") epochs.vectors = Number(row.epoch ?? 0);
      else if (row.table_name === "evidence") epochs.evidence = Number(row.epoch ?? 0);
      else if (row.table_name === "beliefs") epochs.beliefs = Number(row.epoch ?? 0);
    }
  } catch {
    // Absent epoch table is reported via epochsComplete=false below.
  }
  return {
    scopeId,
    generation: readVectorIndexGeneration(db, scopeId),
    dataVersion,
    schemaVersion,
    epochsComplete: tuple !== null,
    epochs,
    marker: readVectorCoverageMarker(db, scopeId),
  };
}

type ProjectionInvalidator = (scopeId?: string) => void;

const PROJECTION_INVALIDATORS = new WeakMap<DatabaseHandle, Set<ProjectionInvalidator>>();
const INVALIDATION_GENERATIONS = new WeakMap<
  DatabaseHandle,
  { global: number; byScope: Map<string, number> }
>();

/** Monotonic in-process invalidation counter for `(db, scopeId)`. */
export function getScopeInvalidationGeneration(db: DatabaseHandle, scopeId: string): number {
  const entry = INVALIDATION_GENERATIONS.get(db);
  if (!entry) return 0;
  return entry.global + (entry.byScope.get(scopeId) ?? 0);
}

/** Registers a cache-clearing callback for one database handle. */
export function registerScopeProjectionInvalidator(
  db: DatabaseHandle,
  invalidator: ProjectionInvalidator,
): void {
  let set = PROJECTION_INVALIDATORS.get(db);
  if (!set) {
    set = new Set();
    PROJECTION_INVALIDATORS.set(db, set);
  }
  set.add(invalidator);
}

/**
 * Drops every projection cache registered for `db` (optionally only one
 * scope). Triggers already invalidate automatically; this is for explicit
 * forget/close hooks and tests.
 */
export function invalidateScopeProjectionCaches(db: DatabaseHandle, scopeId?: string): void {
  let gen = INVALIDATION_GENERATIONS.get(db);
  if (!gen) {
    gen = { global: 0, byScope: new Map() };
    INVALIDATION_GENERATIONS.set(db, gen);
  }
  if (scopeId === undefined) gen.global += 1;
  else gen.byScope.set(scopeId, (gen.byScope.get(scopeId) ?? 0) + 1);

  const set = PROJECTION_INVALIDATORS.get(db);
  if (!set) return;
  for (const invalidator of [...set]) {
    try {
      invalidator(scopeId);
    } catch {
      /* an invalidator must never break the caller */
    }
  }
}
