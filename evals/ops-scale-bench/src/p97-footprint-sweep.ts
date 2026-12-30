import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DeterministicMultilingualEmbedder, buildScopedVectorIndexFromRawBlobs, exactScopedVectorSearch,
  matchesLabels, openDatabase, scopedVectorSlabBytes, twoStageScopedVectorSearch, validateLabels,
  type DatabaseHandle, type LabelFilter, type ScopedVectorHit,
} from "@mocaos/cortex-core";
export interface FootprintSweepPoint {
  rows: number;
  selectivity: number;
  usedSnapshot: boolean;
  exactParity: boolean;
  rssBytes: number;
  coldRssBytes: number;
  warmRssBytes: number;
  coldPeakRssBytes: number;
  warmPeakRssBytes: number;
  peakRssBytes: number;
  reservedSlabBytes: number;
  dbBytes: number;
  walBytes: number;
}
export interface FootprintSweepInput { rowCounts?: readonly number[]; selectivities?: readonly number[]; maxSlabBytes?: number }
export interface FootprintSweepResult {
  ok: boolean;
  points: FootprintSweepPoint[];
  maxSlabBytes: number;
  fitClaim: boolean;
  fitReasons: string[];
}
const MAX_SNAPSHOT_ROWS = 4_096, DEFAULT_MAX_SLAB_BYTES = 64 * 1024 * 1024, DIM = 256, TOP_K = 5;
const DEFAULT_ROW_COUNTS: readonly number[] = [1_024, 4_096, 4_097];
const DEFAULT_SELECTIVITIES: readonly number[] = [0.1, 0.5, 1];
const SCOPE = "scope:footprint-sweep", QUERY = "r7 t3 p11";
const embedder = new DeterministicMultilingualEmbedder(DIM);
interface Hit { id: string; score: number }
type StoredRow = { id: string; metadata_json: string; vector: Uint8Array; norm_sq: number };
type BlobRow = { id: string; scope_id: string; vector: Uint8Array };

function squaredNorm(v: Float32Array): number {
  let sum = 0; for (let i = 0; i < v.length; i += 1) { const x = v[i] ?? 0; sum += x * x; } return sum;
}
const rankOf = (i: number): number => Math.imul(i + 1, 0x9e3779b1) >>> 0;
function normalizeRows(values?: readonly number[]): number[] {
  const out = values?.filter((v) => Number.isFinite(v) && v >= 0).map((v) => Math.floor(v)) ?? [];
  return out.length > 0 ? out : [...DEFAULT_ROW_COUNTS];
}
function normalizeSelectivities(values?: readonly number[]): number[] {
  const out = values?.filter((v) => Number.isFinite(v)).map((v) => Math.min(1, Math.max(0, v))) ?? [];
  return out.length > 0 ? out : [...DEFAULT_SELECTIVITIES];
}
const compareHits = (a: Hit, b: Hit): number => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
function hitsEqual(a: readonly Hit[], b: readonly Hit[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i], y = b[i];
    if (x === undefined || y === undefined || x.id !== y.id || Math.abs(x.score - y.score) > 1e-9) return false;
  }
  return true;
}
const parseMetadata = (raw: string): unknown => { try { return JSON.parse(raw) as unknown; } catch { return undefined; } };
const fileSize = (path: string): number => { try { return statSync(path).size; } catch { return 0; } };
function actualPeakRssBytes(): number {
  const maxRss = (process.resourceUsage() as { maxRSS?: number }).maxRSS;
  const reported =
    typeof maxRss === "number" && Number.isFinite(maxRss) && maxRss > 0 ? maxRss * 1024 : 0;
  return Math.max(process.memoryUsage().rss, reported);
}
function currentRssBytes(): number {
  return process.memoryUsage().rss;
}
function totalChanges(db: DatabaseHandle): number {
  const n = Number(db.prepare("SELECT total_changes() AS n").get<{ n: number | bigint }>()?.n ?? 0); return Number.isFinite(n) ? n : 0;
}
function rowsOf<T>(db: DatabaseHandle, sql: string): Iterable<T> {
  const stmt = db.prepare(sql);
  return (typeof stmt.iterate === "function" ? stmt.iterate<T>(SCOPE) : stmt.all<T>(SCOPE)) as Iterable<T>;
}
function scoreVector(query: Float32Array, qNormSq: number, bytes: Uint8Array, normSq: number, scratch: Float32Array): number {
  new Uint8Array(scratch.buffer).set(bytes.subarray(0, scratch.byteLength));
  let dot = 0; for (let i = 0; i < scratch.length; i += 1) dot += (query[i] ?? 0) * (scratch[i] ?? 0);
  if (qNormSq <= 0 || normSq <= 0) return 0;
  const score = dot / Math.sqrt(qNormSq * normSq); return Number.isFinite(score) ? score : 0;
}
function buildStore(path: string, rows: number, selectivities: readonly number[]): DatabaseHandle {
  const db = openDatabase(path);
  try {
    db.exec("CREATE TABLE footprint_vectors (id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, metadata_json TEXT NOT NULL, vector BLOB NOT NULL, norm_sq REAL NOT NULL)");
    const insert = db.prepare("INSERT INTO footprint_vectors (id, scope_id, metadata_json, vector, norm_sq) VALUES (?, ?, ?, ?, ?)");
    const targets = selectivities.map((s) => Math.min(rows, Math.max(0, Math.round(s * rows))));
    const order = Array.from({ length: rows }, (_, i) => i).sort((a, b) => rankOf(a) - rankOf(b) || a - b);
    const rank = new Int32Array(rows);
    order.forEach((row, pos) => { rank[row] = pos; });
    db.transaction(() => {
      for (let i = 0; i < rows; i += 1) {
        const labels: Record<string, string> = {}, pos = rank[i] ?? rows;
        for (let j = 0; j < selectivities.length; j += 1) {
          if (pos < (targets[j] ?? 0)) labels[`sel_${j}`] = "in";
        }
        const vec = embedder.embedSync(`r${i} t${i % 17} p${i % 23}`);
        insert.run(`row-${String(i).padStart(6, "0")}`, SCOPE, JSON.stringify({ labels }), new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength), squaredNorm(vec));
      }
    });
    return db;
  } catch (error) { db.close(); throw error; }
}
function eligibleIds(db: DatabaseHandle, filter: LabelFilter): Set<string> {
  const ids = new Set<string>();
  for (const row of rowsOf<{ id: string; metadata_json: string }>(db, "SELECT id, metadata_json FROM footprint_vectors WHERE scope_id = ?")) if (matchesLabels(parseMetadata(row.metadata_json), filter)) ids.add(row.id);
  return ids;
}
function buildSnapshot(db: DatabaseHandle, rows: number) {
  const iterable = rowsOf<BlobRow>(db, "SELECT id, scope_id, vector FROM footprint_vectors WHERE scope_id = ?");
  function* blobs() { for (const row of iterable) yield { id: row.id, scopeId: row.scope_id, itemType: "evidence" as const, floatBytes: row.vector }; }
  return buildScopedVectorIndexFromRawBlobs(blobs(), DIM, rows);
}
function scanHits(db: DatabaseHandle, filter: LabelFilter, query: Float32Array, qNormSq: number, bounded: number | undefined): Hit[] {
  const scratch = new Float32Array(DIM), hits: Hit[] = [];
  for (const row of rowsOf<StoredRow>(db, "SELECT id, metadata_json, vector, norm_sq FROM footprint_vectors WHERE scope_id = ?")) {
    if (!matchesLabels(parseMetadata(row.metadata_json), filter)) continue;
    const hit: Hit = { id: row.id, score: scoreVector(query, qNormSq, row.vector, row.norm_sq, scratch) };
    if (bounded === undefined) { hits.push(hit); continue; }
    if (hits.length < bounded) { hits.push(hit); hits.sort(compareHits); }
    else {
      const worst = hits[bounded - 1];
      if (worst !== undefined && compareHits(hit, worst) < 0) { hits[bounded - 1] = hit; hits.sort(compareHits); }
    }
  }
  hits.sort(compareHits);
  return bounded === undefined ? hits.slice(0, TOP_K) : hits.slice(0, bounded);
}
const toHits = (hits: readonly ScopedVectorHit[]): Hit[] => hits.map((hit) => ({ id: hit.id, score: hit.score }));

export async function runFootprintBoundarySweep(input: FootprintSweepInput = {}): Promise<FootprintSweepResult> {
  const rowCounts = normalizeRows(input.rowCounts), selectivities = normalizeSelectivities(input.selectivities);
  const maxSlabBytes = typeof input.maxSlabBytes === "number" && Number.isFinite(input.maxSlabBytes) && input.maxSlabBytes >= 0
    ? Math.floor(input.maxSlabBytes) : DEFAULT_MAX_SLAB_BYTES;
  const query = embedder.embedSync(QUERY), qNormSq = squaredNorm(query), points: FootprintSweepPoint[] = [];
  let readWrites = false;
  for (const rows of rowCounts) {
    const dir = mkdtempSync(join(tmpdir(), "cortex-p97-footprint-")), dbPath = join(dir, "footprint.sqlite");
    let db: DatabaseHandle | undefined;
    try {
      const store = buildStore(dbPath, rows, selectivities);
      db = store;
      const readBaseline = totalChanges(store);
      const slabReservationBytes = scopedVectorSlabBytes(DIM, rows);
      // Strict cap: a snapshot is admissible only when its exact reserved slab
      // fits the declared cap. There is no 1024-byte floor exception.
      const usedSnapshot =
        rows > 0 &&
        rows <= MAX_SNAPSHOT_ROWS &&
        slabReservationBytes <= maxSlabBytes;
      const snapshot = usedSnapshot ? buildSnapshot(store, rows) : undefined;
      for (let j = 0; j < selectivities.length; j += 1) {
        const selectivity = selectivities[j];
        if (selectivity === undefined) continue;
        const filter = validateLabels({ all: { [`sel_${j}`]: "in" } }), eligible = eligibleIds(store, filter);
        const runs: Hit[][] = [];
        let reference: Hit[];
        if (snapshot !== undefined) {
          const base = {
            authorizedScopes: [SCOPE], scopeIds: [SCOPE], vector: query, topK: TOP_K,
            shortlistCap: rows, exactThreshold: rows, minScore: -2, isEligible: (id: string) => eligible.has(id),
          };
          reference = toHits(exactScopedVectorSearch(snapshot, base).hits);
          for (let warm = 0; warm < 2; warm += 1) runs.push(toHits(twoStageScopedVectorSearch(snapshot, base).hits));
        } else {
          reference = scanHits(store, filter, query, qNormSq, undefined);
          for (let warm = 0; warm < 2; warm += 1) runs.push(scanHits(store, filter, query, qNormSq, TOP_K));
        }
        const coldRssBytes = currentRssBytes();
        const coldPeakRssBytes = actualPeakRssBytes();
        const first = runs[0], second = runs[1];
        const exactParity = first !== undefined && second !== undefined &&
          hitsEqual(first, reference) && hitsEqual(second, reference) && hitsEqual(first, second);
        if (totalChanges(store) !== readBaseline) readWrites = true;
        const warmRssBytes = currentRssBytes();
        const warmPeakRssBytes = actualPeakRssBytes();
        const peakRssBytes = Math.max(coldPeakRssBytes, warmPeakRssBytes);
        points.push({
          rows,
          selectivity,
          usedSnapshot,
          exactParity,
          rssBytes: warmRssBytes,
          coldRssBytes,
          warmRssBytes,
          coldPeakRssBytes,
          warmPeakRssBytes,
          peakRssBytes,
          reservedSlabBytes: usedSnapshot ? slabReservationBytes : 0,
          dbBytes: fileSize(dbPath),
          walBytes: fileSize(`${dbPath}-wal`),
        });
      }
    } finally {
      db?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const expectedSnapshot = (r: number): boolean =>
    r > 0 && r <= MAX_SNAPSHOT_ROWS && scopedVectorSlabBytes(DIM, r) <= maxSlabBytes;
  const fitReasons: string[] = [];
  if (points.length === 0) fitReasons.push("no_points");
  if (readWrites) fitReasons.push("read_writes_observed");
  if (points.some((p) => !p.exactParity)) fitReasons.push("exact_parity_failed");
  if (maxSlabBytes < scopedVectorSlabBytes(DIM, 1)) {
    fitReasons.push("tiny_cap_below_minimum_slab");
  }
  if (!points.some((p) => p.usedSnapshot)) fitReasons.push("no_snapshot_fit_observed");
  if (points.some((p) => p.usedSnapshot !== expectedSnapshot(p.rows))) {
    fitReasons.push("slab_cap_exception_observed");
  }
  if (
    points.some(
      (p) =>
        p.usedSnapshot &&
        (p.reservedSlabBytes <= 0 ||
          p.reservedSlabBytes > maxSlabBytes ||
          p.reservedSlabBytes !== scopedVectorSlabBytes(DIM, p.rows)),
    )
  ) {
    fitReasons.push("reserved_slab_exceeds_cap");
  }
  if (
    points.some(
      (p) =>
        !(
          Number.isFinite(p.coldPeakRssBytes) &&
          p.coldPeakRssBytes > 0 &&
          Number.isFinite(p.warmPeakRssBytes) &&
          p.warmPeakRssBytes > 0
        ),
    )
  ) {
    fitReasons.push("missing_cold_or_warm_rss");
  }
  if (points.some((p) => !(Number.isFinite(p.walBytes) && p.walBytes >= 0))) {
    fitReasons.push("missing_wal_bytes");
  }
  const fitClaim = fitReasons.length === 0;
  return {
    ok: points.length > 0 && !readWrites && points.every((point) => point.exactParity),
    points,
    maxSlabBytes,
    fitClaim,
    fitReasons,
  };
}
