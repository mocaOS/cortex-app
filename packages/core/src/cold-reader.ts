/**
 * Wave P4 — bounded read-only SQLite cold-reader worker.
 *
 * On a file-backed WAL store, cold document/coverage/enrichment projections
 * (the grouped `documentsCteSql` pass, vision aggregation and the scope count
 * queries) are expensive enough to stall the HTTP event loop for 200–400 ms
 * while a shared writer keeps invalidating the epoch caches. This module moves
 * exactly those read-only projections onto ONE lazily spawned worker thread:
 *
 *  - the worker runs the **exact** SQL and bound parameters built by the
 *    authoritative helpers in `graph-queries.ts` / `enrichment-store.ts`, so
 *    there is no second copy of the query semantics that could drift;
 *  - it opens a genuine read-only connection (`bun:sqlite` `readonly: true` or
 *    `node:sqlite` `readOnly: true`) with read-only pragmas only (`query_only`,
 *    `busy_timeout`, `temp_store`, `mmap_size`) and wraps each multi-query job
 *    in one read transaction so every row set comes from a single WAL snapshot;
 *  - the worker is spawned from an inline `eval: true` string, so it works
 *    identically from TypeScript sources, packed tarballs and the single-file
 *    `cortex.js` bundle (no external imports, no worker file URL);
 *  - `worker.unref()` keeps it from pinning a process open, and `db.close()`
 *    (via `onDatabaseClose`) terminates it and rejects in-flight work cleanly.
 *
 * Freshness protocol: the main thread samples `epochBefore` BEFORE posting the
 * job, and re-samples `epochAfter` when the rows come back. Only an unchanged
 * epoch is allowed to populate the shared warm cache (`SNAPSHOT_CACHE` /
 * `SCOPE_ENRICHMENT_COUNTS_CACHE`). When a write commits mid-flight the worker
 * result is still returned directly to the waiting request (it is a consistent
 * point-in-time WAL snapshot from before that write), the cache is left
 * untouched so it can never serve stale post-forget data, and at most one
 * off-thread retry attempts to settle on the new epoch. Nothing ever falls back
 * to blocking synchronous SQL on the main event loop except for legacy /
 * `:memory:` databases where no worker path exists.
 */

import { getScopeInvalidationGeneration } from "./scope-epochs.ts";
import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";

import {
  hasColdQueryablePath,
  listScopeDocuments,
  materializeScopeDocumentsSnapshot,
  planScopeDocumentsSnapshot,
  queryGraphCore,
  readPlannedScopeDocumentsEpochKey,
  readScopeDocumentsCoverage,
  storeScopeDocumentsSnapshot,
  withPinnedScopeDocumentsSnapshots,
  type ColdQuerySpec,
  type DocumentGroupRow,
  type ScopeDocumentsCoverage,
  type ScopeDocumentsOptions,
  type ScopeDocumentsResult,
  type ScopeDocumentsSnapshot,
  type ScopeDocumentsSnapshotPlan,
} from "./graph-queries.ts";
import {
  computeScopeEnrichmentCountsFromQueryResults,
  planScopeEnrichmentCounts,
  readScopeEnrichmentCounts,
  readScopeEnrichmentCountsEpochKey,
  storeScopeEnrichmentCounts,
  type ReadScopeEnrichmentCountsOptions,
  type ScopeEnrichmentCounts,
} from "./enrichment-store.ts";
import {
  listScopeDocumentsAcrossScopes,
  queryGraphCoreAcrossScopes,
} from "./multi-scope-queries.ts";
import type { GraphCoreOptions, GraphCoreResult } from "./graph-queries.ts";
import { onDatabaseClose, type DatabaseHandle } from "./sqlite.ts";
import { buildGraphInspectResponseFromRawRows, type CortexEngine } from "./engine.ts";
import {
  listScopeConflictsPaged,
  planScopeConflictKeys,
  readScopeConflictKeysEpochKey,
  storeScopeConflictKeys,
  withPinnedScopeConflictKeys,
  type ListScopeConflictsOptions,
  type PagedScopeConflictsResult,
} from "./conflicts-timeline.ts";

/** Bounded worker queue and per-job timeout. */
const COLD_READER_MAX_PENDING = 64;
const COLD_READER_TIMEOUT_MS = 15_000;
/** A full `graphInspect` export (44.8 MB JSON on the 13.76 GB corpus) may
 * legitimately take 5–15 s off-thread; give it a generous budget. */
const GRAPH_INSPECT_FULL_JSON_TIMEOUT_MS = 60_000;
const COLD_READER_MAX_ATTEMPTS = 2;

/**
 * Inline worker source (CommonJS eval worker: works under Bun and Node 22+ and
 * inside the single-file CLI bundle). It intentionally contains no template
 * interpolation or external imports; the only driver modules are the runtime
 * built-ins `bun:sqlite` / `node:sqlite`.
 */
const INLINE_WORKER_CODE = String.raw`
"use strict";
const { parentPort, workerData } = require("node:worker_threads");

let conn = null;
let openError = null;
const statements = new Map();

function openConnection() {
  if (conn) return conn;
  if (openError) throw openError;
  const dbPath = workerData && typeof workerData.dbPath === "string" ? workerData.dbPath : "";
  if (!dbPath) {
    openError = new Error("cold-reader worker requires workerData.dbPath");
    throw openError;
  }
  const failures = [];
  const attempts = [
    function () {
      const mod = require("bun:sqlite");
      if (!mod || typeof mod.Database !== "function") throw new Error("bun:sqlite Database missing");
      return new mod.Database(dbPath, { readonly: true });
    },
    function () {
      const mod = require("node:sqlite");
      if (!mod || typeof mod.DatabaseSync !== "function") {
        throw new Error("node:sqlite DatabaseSync missing");
      }
      return new mod.DatabaseSync(dbPath, { readOnly: true });
    },
  ];
  for (let index = 0; index < attempts.length; index += 1) {
    try {
      conn = attempts[index]();
      break;
    } catch (error) {
      failures.push(String(error && error.message ? error.message : error));
    }
  }
  if (!conn) {
    openError = new Error("cold-reader cannot open read-only SQLite: " + failures.join("; "));
    throw openError;
  }
  // Read-only pragmas ONLY: never journal_mode = WAL or any write/DDL.
  conn.exec("PRAGMA query_only = ON");
  conn.exec("PRAGMA busy_timeout = 5000");
  conn.exec("PRAGMA temp_store = MEMORY");
  conn.exec("PRAGMA mmap_size = 268435456");
  return conn;
}

function prepare(sql) {
  let statement = statements.get(sql);
  if (!statement) {
    statement = openConnection().prepare(sql);
    statements.set(sql, statement);
  }
  return statement;
}

function executeQueries(queries) {
  const results = [];
  const connection = openConnection();
  let inTransaction = false;
  try {
    connection.exec("BEGIN");
    inTransaction = true;
  } catch (_error) {
    inTransaction = false;
  }
  try {
    for (let index = 0; index < queries.length; index += 1) {
      const query = queries[index];
      try {
        const statement = prepare(query.sql);
        const params = Array.isArray(query.params) ? query.params : [];
        const rows = statement.all(...params);
        results.push({ id: query.id, ok: true, rows: rows });
      } catch (error) {
        results.push({
          id: query.id,
          ok: false,
          error: String(error && error.message ? error.message : error),
          rows: [],
        });
      }
    }
  } finally {
    if (inTransaction) {
      try {
        connection.exec("COMMIT");
      } catch (_error) {
        /* read transaction cleanup is best-effort */
      }
    }
  }
  return results;
}

if (parentPort) {
  parentPort.on("message", function (message) {
    if (!message || typeof message !== "object") return;
    const id = message.id;
    try {
      if (
        message.type !== "documents_snapshot" &&
        message.type !== "enrichment_counts" &&
        message.type !== "conflict_keys" &&
        message.type !== "graph_inspect_full_json"
      ) {
        parentPort.postMessage({ id: id, ok: false, error: "unknown cold-reader job type" });
        return;
      }
      const queries = Array.isArray(message.queries) ? message.queries : [];
      const results = executeQueries(queries);
      if (message.type === "graph_inspect_full_json") {
        const byId = {};
        for (let index = 0; index < results.length; index += 1) {
          const result = results[index];
          if (!result || result.ok === false) {
            throw new Error(
              (result && result.error) || "graph_inspect_full_json query failed",
            );
          }
          byId[result.id] = result;
        }
        const rowsOf = function (key) {
          const entry = byId[key];
          return entry && Array.isArray(entry.rows) ? entry.rows : [];
        };
        const countsRaw = rowsOf("stats_counts")[0] || {};
        const documentRow = rowsOf("stats_documents")[0] || {};
        const autoRow = rowsOf("stats_auto_entities")[0] || {};
        const rows = {
          entities: rowsOf("entities"),
          contested: rowsOf("contested"),
          stats: {
            counts: {
              evidence: Number(countsRaw.evidence || 0),
              beliefs: Number(countsRaw.beliefs || 0),
              entities: Number(countsRaw.entities || 0),
              relations: Number(countsRaw.relations || 0),
              auto_entity_links: Number(countsRaw.auto_entity_links || 0),
              tombstones: Number(countsRaw.tombstones || 0),
              derivations: Number(countsRaw.derivations || 0),
            },
            documents: Number(documentRow.n || 0),
            autoEntities: Number(autoRow.n || 0),
          },
        };
        if (typeof message.builderSource !== "string" || message.builderSource.length === 0) {
          throw new Error("graph_inspect_full_json requires builderSource");
        }
        const build = new Function("return (" + message.builderSource + ");")();
        const communitiesInfo = message.communitiesInfo || { communitiesCount: 0 };
        const payload = build(message.scopeId, rows, communitiesInfo);
        const json = JSON.stringify(payload);
        const bytes = new TextEncoder().encode(json);
        parentPort.postMessage({ id: id, ok: true, jsonBytes: bytes }, [bytes.buffer]);
        return;
      }
      parentPort.postMessage({ id: id, ok: true, results: results });
    } catch (error) {
      parentPort.postMessage({
        id: id,
        ok: false,
        error: String(error && error.message ? error.message : error),
      });
    }
  });
}
`;

interface WorkerQueryResult {
  id?: string;
  ok?: boolean;
  rows?: unknown[];
  error?: string;
}

interface WorkerResponse {
  id?: number;
  ok?: boolean;
  error?: string;
  results?: WorkerQueryResult[];
  jsonBytes?: Uint8Array | ArrayBuffer | ArrayBufferView;
}

type ColdReaderJobType =
  | "documents_snapshot"
  | "enrichment_counts"
  | "conflict_keys"
  | "graph_inspect_full_json";

interface PendingWorkerJob {
  resolve: (response: WorkerResponse) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ColdReaderState {
  db: DatabaseHandle;
  closed: boolean;
  worker?: Worker;
  nextId: number;
  pending: Map<number, PendingWorkerJob>;
  inflight: Map<string, Promise<unknown>>;
  jobsPosted: number;
}

const COLD_STATES = new WeakMap<DatabaseHandle, ColdReaderState>();
let ACTIVE_WORKERS = 0;

function isFileBackedDb(db: DatabaseHandle): boolean {
  const path = db.path;
  if (!hasColdQueryablePath(path)) return false;
  try {
    return existsSync(path);
  } catch {
    return false;
  }
}

function shutdownState(state: ColdReaderState): void {
  if (state.closed) return;
  state.closed = true;
  const error = new Error("cold-reader closed");
  for (const [id, pending] of state.pending) {
    clearTimeout(pending.timer);
    state.pending.delete(id);
    try {
      pending.reject(error);
    } catch {
      /* rejections are consumed by the loader */
    }
  }
  state.pending.clear();
  state.inflight.clear();
  const worker = state.worker;
  state.worker = undefined;
  if (worker) {
    try {
      void worker.terminate();
    } catch {
      /* already terminated */
    }
  }
  COLD_STATES.delete(state.db);
}

function coldStateFor(db: DatabaseHandle): ColdReaderState {
  let state = COLD_STATES.get(db);
  if (!state) {
    const created: ColdReaderState = {
      db,
      closed: false,
      nextId: 0,
      pending: new Map(),
      inflight: new Map(),
      jobsPosted: 0,
    };
    state = created;
    COLD_STATES.set(db, created);
    onDatabaseClose(db, () => {
      shutdownState(created);
    });
  }
  return state;
}

function failWorker(state: ColdReaderState, worker: Worker, error: Error): void {
  if (state.worker === worker) state.worker = undefined;
  const pending = [...state.pending.entries()];
  state.pending.clear();
  for (const [, entry] of pending) {
    clearTimeout(entry.timer);
    entry.reject(error);
  }
  try {
    void worker.terminate();
  } catch {
    /* already terminated */
  }
}

function ensureWorker(state: ColdReaderState): Worker | null {
  if (state.closed) return null;
  if (state.worker) return state.worker;
  if (!isFileBackedDb(state.db)) return null;
  const worker = new Worker(INLINE_WORKER_CODE, {
    eval: true,
    workerData: { dbPath: state.db.path },
  });
  ACTIVE_WORKERS += 1;
  let workerCounted = true;
  const releaseWorkerCount = (): void => {
    if (!workerCounted) return;
    workerCounted = false;
    ACTIVE_WORKERS = Math.max(0, ACTIVE_WORKERS - 1);
  };
  // Never pin a process, test runner or CLI invocation open.
  const maybeUnref = (worker as Worker & { unref?: () => void }).unref;
  if (typeof maybeUnref === "function") maybeUnref.call(worker);
  worker.on("message", (message: WorkerResponse) => {
    if (!message || typeof message.id !== "number") return;
    const entry = state.pending.get(message.id);
    if (!entry) return;
    state.pending.delete(message.id);
    clearTimeout(entry.timer);
    entry.resolve(message);
  });
  worker.on("error", (error: unknown) => {
    releaseWorkerCount();
    failWorker(state, worker, error instanceof Error ? error : new Error(String(error)));
  });
  worker.on("exit", (code: number) => {
    releaseWorkerCount();
    if (state.worker === worker) {
      state.worker = undefined;
      failWorker(state, worker, new Error(`cold-reader worker exited (${code})`));
    }
  });
  state.worker = worker;
  return worker;
}

function postWorkerJob(
  state: ColdReaderState,
  type: ColdReaderJobType,
  queries: readonly ColdQuerySpec[],
  options: { timeoutMs?: number; extra?: Record<string, unknown> } = {},
): Promise<WorkerResponse> {
  if (state.closed) return Promise.reject(new Error("cold-reader closed"));
  const worker = ensureWorker(state);
  if (!worker) return Promise.reject(new Error("cold-reader worker unavailable"));
  if (state.pending.size >= COLD_READER_MAX_PENDING) {
    return Promise.reject(new Error("cold-reader queue is full"));
  }
  const id = ++state.nextId;
  state.jobsPosted += 1;
  const timeoutMs = options.timeoutMs ?? COLD_READER_TIMEOUT_MS;
  return new Promise<WorkerResponse>((resolve, reject) => {
    const timer = setTimeout(() => {
      const entry = state.pending.get(id);
      if (!entry) return;
      state.pending.delete(id);
      reject(new Error("cold-reader job timed out"));
    }, timeoutMs);
    const maybeUnref = (timer as { unref?: () => void }).unref;
    if (typeof maybeUnref === "function") maybeUnref.call(timer);
    state.pending.set(id, { resolve, reject, timer });
    try {
      worker.postMessage({
        ...(options.extra ?? {}),
        id,
        type,
        queries: queries.map((query) => ({
          id: query.id,
          sql: query.sql,
          params: query.params,
        })),
      });
    } catch (error) {
      clearTimeout(timer);
      state.pending.delete(id);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

function resultMapFor(
  queries: readonly ColdQuerySpec[],
  response: WorkerResponse,
): Map<string, WorkerQueryResult> {
  const byId = new Map<string, WorkerQueryResult>();
  const results = Array.isArray(response.results) ? response.results : [];
  for (let index = 0; index < queries.length; index += 1) {
    const query = queries[index];
    if (!query) continue;
    const result = results[index];
    if (result && typeof result === "object") {
      byId.set(query.id, result);
      continue;
    }
    // Fall back to an id match if a future worker reorders results.
    const matched = results.find((entry) => entry && entry.id === query.id);
    byId.set(query.id, matched ?? { ok: false, rows: [] });
  }
  return byId;
}

/**
 * Load one document snapshot off-thread (single-flight per epoch).
 * Returns `null` when the handle is `:memory:`/legacy, the worker failed, or
 * the database closed; callers then use the synchronous authoritative path.
 */
/**
 * O(1) deletion/retraction/invalidation marker for one `(db, scopeId)`.
 *
 * When a concurrent write commits while a cold-reader job is in flight, pure
 * additive inserts are safe to answer with the point-in-time WAL snapshot from
 * before the insert (never cached), avoiding event-loop blocking under write
 * bursts. Any `forget()`, retraction, tombstone or explicit cache invalidation
 * moves this marker — forcing the cold-reader to discard the stale candidate
 * (`null`) so deleted records can NEVER surface in an awaited reply (OB-08/09).
 */
function readScopeDeletionMarker(db: DatabaseHandle, scopeId: string): string {
  const invGen = getScopeInvalidationGeneration(db, scopeId);
  let retractedEvidence = 0;
  let retractedBeliefs = 0;
  let tombstoneCount = 0;
  let tombstoneMaxSeq = 0;
  try {
    retractedEvidence = Number(
      db
        .prepare("SELECT COUNT(*) AS n FROM evidence WHERE scope_id = ? AND status <> 'active'")
        .get<{ n: number }>(scopeId)?.n ?? 0,
    );
  } catch {
    retractedEvidence = -1;
  }
  try {
    retractedBeliefs = Number(
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM beliefs WHERE scope_id = ? AND standing IN ('retracted', 'superseded')",
        )
        .get<{ n: number }>(scopeId)?.n ?? 0,
    );
  } catch {
    retractedBeliefs = -1;
  }
  try {
    const row = db
      .prepare("SELECT COUNT(*) AS n, COALESCE(MAX(seq), 0) AS m FROM tombstones WHERE scope_id = ?")
      .get<{ n: number; m: number }>(scopeId);
    tombstoneCount = Number(row?.n ?? 0);
    tombstoneMaxSeq = Number(row?.m ?? 0);
  } catch {
    tombstoneCount = 0;
    tombstoneMaxSeq = 0;
  }
  return `${invGen}:${retractedEvidence}:${retractedBeliefs}:${tombstoneCount}:${tombstoneMaxSeq}`;
}

async function loadScopeDocumentsSnapshotOffThread(
  db: DatabaseHandle,
  scopeId: string,
): Promise<ScopeDocumentsSnapshot | null> {
  if (!isFileBackedDb(db)) return null;
  const planState = planScopeDocumentsSnapshot(db, scopeId);
  if (planState.state === "legacy") return null;
  if (planState.state === "warm") return planState.snapshot;

  const state = coldStateFor(db);
  if (state.closed) return null;
  const flightKey = `documents\u0000${scopeId}\u0000${planState.plan.cacheKey}`;
  const existing = state.inflight.get(flightKey);
  if (existing) return existing as Promise<ScopeDocumentsSnapshot | null>;

  let plan: ScopeDocumentsSnapshotPlan = planState.plan;
  const promise = (async (): Promise<ScopeDocumentsSnapshot | null> => {
    let snapshot: ScopeDocumentsSnapshot | null = null;
    let deletionBefore = readScopeDeletionMarker(db, scopeId);
    for (let attempt = 0; attempt < COLD_READER_MAX_ATTEMPTS; attempt += 1) {
      if (state.closed) return null;
      deletionBefore = readScopeDeletionMarker(db, scopeId);
      let response: WorkerResponse;
      try {
        response = await postWorkerJob(state, "documents_snapshot", plan.queries);
      } catch {
        return null;
      }
      if (state.closed) return null;
      if (response.ok === false) return null;
      const byId = resultMapFor(plan.queries, response);
      const documentsResult = byId.get("documents");
      if (!documentsResult || documentsResult.ok === false) return null;
      const visionResult = byId.get("vision");
      const candidate = materializeScopeDocumentsSnapshot(
        plan,
        (documentsResult.rows ?? []) as DocumentGroupRow[],
        visionResult && visionResult.ok !== false ? (visionResult.rows ?? []) : undefined,
        Boolean(visionResult && visionResult.ok === false),
      );
      snapshot = candidate;
      const epochAfter = readPlannedScopeDocumentsEpochKey(db, scopeId, plan);
      const deletionAfter = readScopeDeletionMarker(db, scopeId);
      if (epochAfter !== null && epochAfter === plan.cacheKey && deletionAfter === deletionBefore) {
        try {
          storeScopeDocumentsSnapshot(db, scopeId, candidate);
        } catch {
          /* cache budget/storage must never fail the read */
        }
        return candidate;
      }
      if (attempt + 1 < COLD_READER_MAX_ATTEMPTS) {
        const nextState = planScopeDocumentsSnapshot(db, scopeId);
        if (nextState.state === "warm") return nextState.snapshot;
        if (nextState.state === "legacy") return null;
        plan = nextState.plan;
      } else if (deletionAfter !== deletionBefore) {
        // A forget/retraction/invalidation landed during the read: discard the
        // pre-forget snapshot so deleted data can never leak to the caller.
        return null;
      }
    }
    // Pure additive writes only: return the consistent point-in-time WAL snapshot
    // without caching it so the warm cache never goes stale.
    return snapshot;
  })()
    .catch(() => null)
    .finally(() => {
      if (state.inflight.get(flightKey) === promise) state.inflight.delete(flightKey);
    });
  state.inflight.set(flightKey, promise);
  return promise;
}

/**
 * Pre-warm one scope's document/coverage snapshot off-thread if needed.
 * Fast path: 0 IPC when the database is not file-backed, is legacy, or the
 * current epoch is already warm. Never throws.
 */
export async function ensureScopeDocumentsSnapshotAsync(
  db: DatabaseHandle,
  scopeId: string,
): Promise<void> {
  try {
    if (!isFileBackedDb(db)) return;
    const planState = planScopeDocumentsSnapshot(db, scopeId);
    if (planState.state !== "miss") return;
    await loadScopeDocumentsSnapshotOffThread(db, scopeId);
  } catch {
    /* pre-warm is best-effort; the request path falls back to sync SQL */
  }
}

/**
 * Document list with an off-thread cold snapshot build on file-backed WAL
 * stores. Warm responses are served by the unchanged synchronous projection
 * (over a pinned snapshot, so a write landing mid-flight never triggers a
 * blocking rebuild in this request).
 */
export async function listScopeDocumentsAsync(
  db: DatabaseHandle,
  scopeId: string,
  options: ScopeDocumentsOptions = {},
): Promise<ScopeDocumentsResult> {
  let snapshot: ScopeDocumentsSnapshot | null = null;
  try {
    snapshot = await loadScopeDocumentsSnapshotOffThread(db, scopeId);
  } catch {
    snapshot = null;
  }
  if (!snapshot) return listScopeDocuments(db, scopeId, options);
  const pinned = new Map<string, ScopeDocumentsSnapshot>([[scopeId, snapshot]]);
  return withPinnedScopeDocumentsSnapshots(db, pinned, () =>
    listScopeDocuments(db, scopeId, options),
  );
}

/** Multi-scope document list with every cold scope snapshot built off-thread. */
export async function listScopeDocumentsAcrossScopesAsync(
  db: DatabaseHandle,
  scopeIds: readonly string[],
  options: ScopeDocumentsOptions = {},
): Promise<ScopeDocumentsResult> {
  const unique = [...new Set(scopeIds)];
  const snapshots = new Map<string, ScopeDocumentsSnapshot>();
  await Promise.all(
    unique.map(async (scopeId) => {
      try {
        const snapshot = await loadScopeDocumentsSnapshotOffThread(db, scopeId);
        if (snapshot) snapshots.set(scopeId, snapshot);
      } catch {
        /* fall back to sync for this scope */
      }
    }),
  );
  if (snapshots.size === 0) return listScopeDocumentsAcrossScopes(db, scopeIds, options);
  return withPinnedScopeDocumentsSnapshots(db, snapshots, () =>
    listScopeDocumentsAcrossScopes(db, scopeIds, options),
  );
}

/** Validated scope coverage with an off-thread cold snapshot build. */
export async function readScopeDocumentsCoverageAsync(
  db: DatabaseHandle,
  scopeId: string,
): Promise<ScopeDocumentsCoverage> {
  let snapshot: ScopeDocumentsSnapshot | null = null;
  try {
    snapshot = await loadScopeDocumentsSnapshotOffThread(db, scopeId);
  } catch {
    snapshot = null;
  }
  if (!snapshot) return readScopeDocumentsCoverage(db, scopeId);
  const pinned = new Map<string, ScopeDocumentsSnapshot>([[scopeId, snapshot]]);
  return withPinnedScopeDocumentsSnapshots(db, pinned, () =>
    readScopeDocumentsCoverage(db, scopeId),
  );
}

/** Core graph with its document coverage computed off-thread when cold. */
export async function queryGraphCoreAsync(
  db: DatabaseHandle,
  scopeId: string,
  options: GraphCoreOptions = {},
): Promise<GraphCoreResult> {
  let snapshot: ScopeDocumentsSnapshot | null = null;
  try {
    snapshot = await loadScopeDocumentsSnapshotOffThread(db, scopeId);
  } catch {
    snapshot = null;
  }
  if (!snapshot) return queryGraphCore(db, scopeId, options);
  const pinned = new Map<string, ScopeDocumentsSnapshot>([[scopeId, snapshot]]);
  return withPinnedScopeDocumentsSnapshots(db, pinned, () =>
    queryGraphCore(db, scopeId, options),
  );
}

/** Multi-scope core graph with every cold scope snapshot built off-thread. */
export async function queryGraphCoreAcrossScopesAsync(
  db: DatabaseHandle,
  scopeIds: readonly string[],
  options: GraphCoreOptions = {},
): Promise<GraphCoreResult> {
  const unique = [...new Set(scopeIds)];
  const snapshots = new Map<string, ScopeDocumentsSnapshot>();
  await Promise.all(
    unique.map(async (scopeId) => {
      try {
        const snapshot = await loadScopeDocumentsSnapshotOffThread(db, scopeId);
        if (snapshot) snapshots.set(scopeId, snapshot);
      } catch {
        /* fall back to sync for this scope */
      }
    }),
  );
  if (snapshots.size === 0) return queryGraphCoreAcrossScopes(db, scopeIds, options);
  return withPinnedScopeDocumentsSnapshots(db, snapshots, () =>
    queryGraphCoreAcrossScopes(db, scopeIds, options),
  );
}

async function loadScopeEnrichmentCountsOffThread(
  db: DatabaseHandle,
  scopeId: string,
  planState: Extract<ReturnType<typeof planScopeEnrichmentCounts>, { state: "miss" }>,
  options: ReadScopeEnrichmentCountsOptions,
): Promise<ScopeEnrichmentCounts | null> {
  const state = coldStateFor(db);
  if (state.closed) return null;
  const flightKey = `enrichment\u0000${scopeId}\u0000${planState.key}`;
  const existing = state.inflight.get(flightKey);
  if (existing) return existing as Promise<ScopeEnrichmentCounts | null>;

  let plan = planState;
  const promise = (async (): Promise<ScopeEnrichmentCounts | null> => {
    let lastCounts: ScopeEnrichmentCounts | null = null;
    let deletionBefore = readScopeDeletionMarker(db, scopeId);
    for (let attempt = 0; attempt < COLD_READER_MAX_ATTEMPTS; attempt += 1) {
      if (state.closed) return null;
      deletionBefore = readScopeDeletionMarker(db, scopeId);
      // Coverage comes from the shared single-flight document snapshot loader:
      // a concurrent GET /v1/documents and GET /v1/enrich/status pay for ONE
      // cold grouped pass, not two.
      let coverage: ScopeDocumentsCoverage;
      const docPlan = planScopeDocumentsSnapshot(db, scopeId);
      if (docPlan.state === "legacy") {
        coverage = readScopeDocumentsCoverage(db, scopeId);
      } else if (docPlan.state === "warm") {
        coverage = docPlan.snapshot.coverage;
      } else {
        const snapshot = await loadScopeDocumentsSnapshotOffThread(db, scopeId);
        if (!snapshot) return null;
        coverage = snapshot.coverage;
      }
      if (state.closed) return null;
      let response: WorkerResponse;
      try {
        response = await postWorkerJob(state, "enrichment_counts", plan.queries);
      } catch {
        return null;
      }
      if (state.closed) return null;
      if (response.ok === false) return null;
      const byId = resultMapFor(plan.queries, response);
      const results = new Map<string, readonly Record<string, unknown>[] | null>();
      for (const query of plan.queries) {
        const result = byId.get(query.id);
        if (!result || result.ok === false) results.set(query.id, null);
        else results.set(query.id, (result.rows ?? []) as Record<string, unknown>[]);
      }
      const counts = computeScopeEnrichmentCountsFromQueryResults(coverage, results);
      lastCounts = counts;
      const epochAfter = readScopeEnrichmentCountsEpochKey(db, scopeId);
      const deletionAfter = readScopeDeletionMarker(db, scopeId);
      if (epochAfter !== null && epochAfter === plan.key && deletionAfter === deletionBefore) {
        try {
          storeScopeEnrichmentCounts(db, scopeId, plan.key, counts);
        } catch {
          /* cache storage must never fail the read */
        }
        return counts;
      }
      if (attempt + 1 < COLD_READER_MAX_ATTEMPTS) {
        const nextPlan = planScopeEnrichmentCounts(db, scopeId, options);
        if (nextPlan.state === "warm") return nextPlan.counts;
        if (nextPlan.state === "legacy") return null;
        plan = nextPlan;
      } else if (deletionAfter !== deletionBefore) {
        return null;
      }
    }
    return lastCounts;
  })()
    .catch(() => null)
    .finally(() => {
      if (state.inflight.get(flightKey) === promise) state.inflight.delete(flightKey);
    });
  state.inflight.set(flightKey, promise);
  return promise;
}

/**
 * Pre-warm one scope's enrichment-count aggregate off-thread if needed.
 * Fast path: 0 IPC when `:memory:`/legacy/within `allowStaleMs`/already warm.
 */
export async function ensureScopeEnrichmentCountsAsync(
  db: DatabaseHandle,
  scopeId: string,
  options: ReadScopeEnrichmentCountsOptions = {},
): Promise<void> {
  try {
    if (!isFileBackedDb(db)) return;
    const planState = planScopeEnrichmentCounts(db, scopeId, options);
    if (planState.state !== "miss") return;
    await loadScopeEnrichmentCountsOffThread(db, scopeId, planState, options);
  } catch {
    /* pre-warm is best-effort */
  }
}

/**
 * Epoch-cached enrichment counts, computed off-thread on file-backed WAL
 * stores. Warm and legacy reads keep the exact synchronous path.
 */
export async function readScopeEnrichmentCountsAsync(
  db: DatabaseHandle,
  scopeId: string,
  options: ReadScopeEnrichmentCountsOptions = {},
): Promise<ScopeEnrichmentCounts> {
  const planState = planScopeEnrichmentCounts(db, scopeId, options);
  if (planState.state === "warm") return planState.counts;
  if (planState.state === "legacy" || !isFileBackedDb(db)) {
    return readScopeEnrichmentCounts(db, scopeId, options);
  }
  let counts: ScopeEnrichmentCounts | null = null;
  try {
    counts = await loadScopeEnrichmentCountsOffThread(db, scopeId, planState, options);
  } catch {
    counts = null;
  }
  if (!counts) return readScopeEnrichmentCounts(db, scopeId, options);
  return counts;
}

function normalizeOffThreadClaimKeys(rows: ReadonlyArray<{ claim_key?: unknown }>): string[] {
  const collected = new Set<string>();
  for (const row of rows) {
    if (row && typeof row.claim_key === "string") collected.add(row.claim_key);
  }
  return [...collected].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

async function loadScopeConflictKeysOffThread(
  db: DatabaseHandle,
  scopeId: string,
): Promise<string[] | null> {
  if (!isFileBackedDb(db)) return null;
  const planState = planScopeConflictKeys(db, scopeId);
  if (planState.state === "legacy") return null;
  if (planState.state === "warm") return planState.claimKeys;

  const state = coldStateFor(db);
  if (state.closed) return null;
  const flightKey = `conflicts\u0000${scopeId}\u0000${planState.key}`;
  const existing = state.inflight.get(flightKey);
  if (existing) return existing as Promise<string[] | null>;

  let plan = planState;
  const promise = (async (): Promise<string[] | null> => {
    let lastKeys: string[] | null = null;
    for (let attempt = 0; attempt < COLD_READER_MAX_ATTEMPTS; attempt += 1) {
      if (state.closed) return null;
      const deletionBefore = readScopeDeletionMarker(db, scopeId);
      const querySpec: ColdQuerySpec = {
        id: plan.query.id,
        sql: plan.query.sql,
        params: plan.query.params as ColdQuerySpec["params"],
      };
      let response: WorkerResponse;
      try {
        response = await postWorkerJob(state, "conflict_keys", [querySpec]);
      } catch {
        return null;
      }
      if (state.closed) return null;
      if (response.ok === false) return null;
      const byId = resultMapFor([querySpec], response);
      const result = byId.get("conflict_keys");
      if (!result || result.ok === false) return null;
      const rows = (result.rows ?? []) as ReadonlyArray<{ claim_key?: unknown }>;
      const epochAfter = readScopeConflictKeysEpochKey(db, scopeId);
      const deletionAfter = readScopeDeletionMarker(db, scopeId);
      if (epochAfter !== null && epochAfter === plan.key && deletionAfter === deletionBefore) {
        try {
          lastKeys = storeScopeConflictKeys(
            db,
            scopeId,
            plan.key,
            rows as ReadonlyArray<{ claim_key: string }>,
          );
        } catch {
          lastKeys = normalizeOffThreadClaimKeys(rows);
        }
        return lastKeys;
      }
      if (attempt + 1 < COLD_READER_MAX_ATTEMPTS) {
        const nextState = planScopeConflictKeys(db, scopeId);
        if (nextState.state === "warm") return nextState.claimKeys;
        if (nextState.state === "legacy") return null;
        plan = nextState;
      } else if (deletionAfter !== deletionBefore) {
        // A forget/retraction/invalidation landed during the read: discard the
        // pre-forget key list so deleted data can never leak to the caller.
        return null;
      } else {
        // Pure additive write: answer from the consistent point-in-time WAL
        // snapshot without caching it so the warm cache never goes stale.
        lastKeys = normalizeOffThreadClaimKeys(rows);
      }
    }
    return lastKeys;
  })()
    .catch(() => null)
    .finally(() => {
      if (state.inflight.get(flightKey) === promise) state.inflight.delete(flightKey);
    });
  state.inflight.set(flightKey, promise);
  return promise;
}

/**
 * Off-thread paginated conflict listing.
 *
 * On a file-backed WAL store an unfiltered paged read (`GET /v1/conflicts?
 * scope=...&limit=50`) computes the conflicting `claim_key` list in the
 * read-only worker thread (single-flight coalesced per epoch) and hydrates ONLY
 * the requested page's claim keys over the warm cache. A warm epoch answers
 * synchronously with 0 worker IPC. Filtered reads (`claimKey`/`query`) and
 * `:memory:`/legacy handles delegate straight to the SQL-pushed synchronous
 * `listScopeConflictsPaged`.
 */
export async function listScopeConflictsPagedAsync(
  engine: CortexEngine,
  scopeId: string,
  options: ListScopeConflictsOptions = {},
): Promise<PagedScopeConflictsResult> {
  if (options.claimKey || options.query || !isFileBackedDb(engine.db)) {
    return listScopeConflictsPaged(engine, scopeId, options);
  }
  if (!engine.getScope(scopeId)) {
    // Preserve the authoritative `scope.not_found` error from the sync path.
    return listScopeConflictsPaged(engine, scopeId, options);
  }
  const planState = planScopeConflictKeys(engine.db, scopeId);
  if (planState.state !== "cold") {
    return listScopeConflictsPaged(engine, scopeId, options);
  }
  let claimKeys: string[] | null = null;
  try {
    claimKeys = await loadScopeConflictKeysOffThread(engine.db, scopeId);
  } catch {
    claimKeys = null;
  }
  if (!claimKeys) return listScopeConflictsPaged(engine, scopeId, options);
  return withPinnedScopeConflictKeys(engine.db, scopeId, claimKeys, () =>
    listScopeConflictsPaged(engine, scopeId, options),
  );
}

/**
 * Full unbounded `GET /v1/graph?scope=` JSON assembled off-thread.
 *
 * Executes the five exact SQL queries inside ONE read transaction on the
 * read-only worker connection, builds the `{ success: true, ...result }`
 * payload with the pure `buildGraphInspectResponseFromRawRows` helper, runs
 * `JSON.stringify` AND UTF-8 encoding inside the worker thread, and returns the
 * serialized bytes — so the main HTTP event loop performs ZERO SQL and ZERO
 * multi-megabyte serialization for a full-graph export.
 *
 * Returns `null` for `:memory:` / legacy / closed handles (caller falls back to
 * the synchronous `graphRequestBody`), or when a `forget()` / retraction moved
 * the scope deletion marker mid-flight so deleted data can never leak.
 */
export async function graphInspectFullJsonAsync(
  engine: CortexEngine,
  scopeId: string,
): Promise<Uint8Array | null> {
  const db = engine.db;
  if (!isFileBackedDb(db)) return null;
  const plan = engine.planFullGraphInspect(scopeId);
  const state = coldStateFor(db);
  if (state.closed) return null;
  const deletionBefore = readScopeDeletionMarker(db, plan.scopeId);
  let response: WorkerResponse;
  try {
    response = await postWorkerJob(state, "graph_inspect_full_json", plan.queries, {
      timeoutMs: GRAPH_INSPECT_FULL_JSON_TIMEOUT_MS,
      extra: {
        scopeId: plan.scopeId,
        communitiesInfo: {
          communitiesCount: plan.communitiesCount,
          ...(plan.communities ? { communities: plan.communities } : {}),
        },
        builderSource: buildGraphInspectResponseFromRawRows.toString(),
      },
    });
  } catch {
    return null;
  }
  if (state.closed) return null;
  if (response.ok === false) return null;
  const rawBytes = response.jsonBytes;
  if (!rawBytes) return null;
  const deletionAfter = readScopeDeletionMarker(db, plan.scopeId);
  if (deletionAfter !== deletionBefore) return null;
  if (rawBytes instanceof Uint8Array) return rawBytes;
  if (rawBytes instanceof ArrayBuffer) return new Uint8Array(rawBytes);
  if (ArrayBuffer.isView(rawBytes)) {
    return new Uint8Array(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
  }
  return null;
}

/**
 * Shut down the cold-reader worker for one handle (server close). Idempotent;
 * `db.close()` also triggers the same cleanup through `onDatabaseClose`.
 */
export function shutdownColdReader(db: DatabaseHandle): void {
  const state = COLD_STATES.get(db);
  if (state) shutdownState(state);
}

/** True when this handle currently owns a live cold-reader worker thread. */
export function hasColdReaderWorker(db: DatabaseHandle): boolean {
  return COLD_STATES.get(db)?.worker !== undefined;
}

/** Diagnostics for tests/telemetry: active module-level worker count. */
export function activeColdReaderWorkerCount(): number {
  return ACTIVE_WORKERS;
}

/** Per-handle diagnostics (jobs posted, pending jobs, in-flight loaders). */
export function coldReaderDiagnostics(db: DatabaseHandle): {
  hasWorker: boolean;
  jobsPosted: number;
  pending: number;
  inflight: number;
} {
  const state = COLD_STATES.get(db);
  if (!state) return { hasWorker: false, jobsPosted: 0, pending: 0, inflight: 0 };
  return {
    hasWorker: state.worker !== undefined,
    jobsPosted: state.jobsPosted,
    pending: state.pending.size,
    inflight: state.inflight.size,
  };
}
