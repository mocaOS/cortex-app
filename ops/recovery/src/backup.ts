/**
 * Quiesced "slow layer" backup for a Cortex data directory.
 *
 * The database is never copied as a raw file: an open WAL database has
 * committed frames living in `cortex.db-wal`, so a file copy can silently
 * lose (or mix) transactions. Instead every backup takes a hot, consistent
 * snapshot with `VACUUM INTO ?`, which SQLite guarantees to be a single
 * committed view even while the engine keeps writing.
 *
 * Around that snapshot the archive preserves the local principal files
 * (`identity.json` / `curator.json`, mode `0600`) and the sync receipts, then
 * records a `cortex/backup@2` manifest with a SHA-256 checksum for *every*
 * archived file plus the audit-chain head hash and record counts. Restore
 * refuses to write a single byte unless the whole manifest verifies.
 */

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

import {
  openDatabase,
  sha256Hex,
  ZERO_HASH,
  type DatabaseHandle,
} from "@mocaos/cortex-core";
import { readLearningParityCounts } from "./p97-derived-parity.ts";

export const BACKUP_SCHEMA = "cortex/backup@2";
export const MANIFEST_FILE = "backup-manifest.json";
export const DATABASE_FILE = "cortex.db";

/** Record counts captured in the manifest and re-asserted on restore. */
export interface BackupCounts {
  scopes: number;
  principals: number;
  evidence: number;
  beliefs: number;
  tombstones: number;
  derivations: number;
  entities: number;
  entityLinks: number;
  relations: number;
  vectors: number;
  encryptionKeys: number;
  workOrders: number;
  auditEntries: number;
}

const COUNT_TABLES: Readonly<Record<keyof BackupCounts, string>> = {
  scopes: "scopes",
  principals: "principals",
  evidence: "evidence",
  beliefs: "beliefs",
  tombstones: "tombstones",
  derivations: "derivations",
  entities: "entities",
  entityLinks: "entity_links",
  relations: "relations",
  vectors: "vectors",
  encryptionKeys: "encryption_keys",
  workOrders: "work_orders",
  auditEntries: "audit_log",
};

export interface BackupFileEntry {
  /** POSIX path relative to the backup root. */
  path: string;
  bytes: number;
  /** Permission bits, e.g. `0o600` for principal files. */
  mode: number;
  sha256: string;
}

export interface BackupManifest {
  schema: typeof BACKUP_SCHEMA;
  createdAt: string;
  sourceDataDir: string;
  sqliteVersion: string;
  databaseFile: string;
  auditHeadHash: string;
  counts: BackupCounts;
  /** Durable learning-table counts captured for restore parity (optional for older manifests). */
  learningCounts?: Record<string, number>;
  files: BackupFileEntry[];
}

export interface SnapshotSummary {
  sqliteVersion: string;
  auditHeadHash: string;
  counts: BackupCounts;
}

export interface CreateBackupOptions {
  /** Replace an existing non-empty output directory. Default: refuse. */
  force?: boolean;
  /** Clock injection for reproducible manifests. */
  now?: () => number;
}

export interface BackupResult {
  backupDir: string;
  manifestPath: string;
  manifest: BackupManifest;
}

export class BackupError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "BackupError";
    this.code = code;
  }
}

/** Streaming SHA-256 so multi-GB database snapshots never load into memory. */
export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

/** Read the version, record counts and audit head hash from an open handle. */
export function readSnapshot(db: DatabaseHandle): SnapshotSummary {
  const version = db
    .prepare("SELECT sqlite_version() AS version")
    .get<{ version: string }>();
  if (!version?.version) {
    throw new BackupError("backup.sqlite_version", "SQLite did not report a version");
  }
  const head = db
    .prepare("SELECT entry_hash FROM audit_log ORDER BY seq DESC LIMIT 1")
    .get<{ entry_hash: string }>();
  const counts = {} as BackupCounts;
  for (const [key, table] of Object.entries(COUNT_TABLES) as Array<
    [keyof BackupCounts, string]
  >) {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get<{ n: number }>();
    counts[key] = Number(row?.n ?? 0);
  }
  return {
    sqliteVersion: version.version,
    auditHeadHash: head?.entry_hash ?? ZERO_HASH,
    counts,
  };
}

export function countsEqual(a: BackupCounts, b: BackupCounts): boolean {
  return (Object.keys(COUNT_TABLES) as Array<keyof BackupCounts>).every(
    (key) => a[key] === b[key],
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const HEX64 = /^[0-9a-f]{64}$/;

/** Parse and structurally validate a manifest (fail closed on anything odd). */
export function parseBackupManifest(raw: unknown): BackupManifest {
  if (!isPlainObject(raw)) {
    throw new BackupError("backup.manifest_invalid", "manifest is not a JSON object");
  }
  if (raw.schema !== BACKUP_SCHEMA) {
    throw new BackupError(
      "backup.manifest_schema",
      `unsupported manifest schema ${String(raw.schema)} (expected ${BACKUP_SCHEMA})`,
    );
  }
  if (typeof raw.createdAt !== "string" || Number.isNaN(Date.parse(raw.createdAt))) {
    throw new BackupError("backup.manifest_invalid", "manifest createdAt is missing or invalid");
  }
  if (typeof raw.sqliteVersion !== "string" || raw.sqliteVersion.length === 0) {
    throw new BackupError("backup.manifest_invalid", "manifest sqliteVersion is missing");
  }
  if (typeof raw.databaseFile !== "string" || raw.databaseFile.length === 0) {
    throw new BackupError("backup.manifest_invalid", "manifest databaseFile is missing");
  }
  if (typeof raw.auditHeadHash !== "string" || !HEX64.test(raw.auditHeadHash)) {
    throw new BackupError("backup.manifest_invalid", "manifest auditHeadHash is not a sha256 hex digest");
  }
  if (!isPlainObject(raw.counts)) {
    throw new BackupError("backup.manifest_invalid", "manifest counts are missing");
  }
  const counts = {} as BackupCounts;
  for (const key of Object.keys(COUNT_TABLES) as Array<keyof BackupCounts>) {
    const value = raw.counts[key];
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
      throw new BackupError("backup.manifest_invalid", `manifest counts.${key} is invalid`);
    }
    counts[key] = value;
  }
  if (!Array.isArray(raw.files) || raw.files.length === 0) {
    throw new BackupError("backup.manifest_invalid", "manifest files are missing");
  }
  const files: BackupFileEntry[] = raw.files.map((entry, index) => {
    if (!isPlainObject(entry)) {
      throw new BackupError("backup.manifest_invalid", `manifest files[${index}] is invalid`);
    }
    if (typeof entry.path !== "string" || entry.path.length === 0) {
      throw new BackupError("backup.manifest_invalid", `manifest files[${index}].path is invalid`);
    }
    if (typeof entry.bytes !== "number" || !Number.isInteger(entry.bytes) || entry.bytes < 0) {
      throw new BackupError("backup.manifest_invalid", `manifest files[${index}].bytes is invalid`);
    }
    if (typeof entry.mode !== "number" || !Number.isInteger(entry.mode)) {
      throw new BackupError("backup.manifest_invalid", `manifest files[${index}].mode is invalid`);
    }
    if (typeof entry.sha256 !== "string" || !HEX64.test(entry.sha256)) {
      throw new BackupError("backup.manifest_invalid", `manifest files[${index}].sha256 is invalid`);
    }
    return {
      path: entry.path,
      bytes: entry.bytes,
      mode: entry.mode,
      sha256: entry.sha256,
    };
  });
  if (!files.some((file) => file.path === raw.databaseFile)) {
    throw new BackupError(
      "backup.manifest_invalid",
      `manifest does not checksum its database file ${String(raw.databaseFile)}`,
    );
  }
  let learningCounts: Record<string, number> | undefined;
  if (raw.learningCounts !== undefined) {
    if (!isPlainObject(raw.learningCounts)) {
      throw new BackupError("backup.manifest_invalid", "manifest learningCounts is invalid");
    }
    learningCounts = {};
    for (const [table, value] of Object.entries(raw.learningCounts)) {
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
        throw new BackupError(
          "backup.manifest_invalid",
          `manifest learningCounts.${table} is invalid`,
        );
      }
      learningCounts[table] = value;
    }
  }
  return {
    schema: BACKUP_SCHEMA,
    createdAt: raw.createdAt,
    sourceDataDir: typeof raw.sourceDataDir === "string" ? raw.sourceDataDir : "",
    sqliteVersion: raw.sqliteVersion,
    databaseFile: raw.databaseFile,
    auditHeadHash: raw.auditHeadHash,
    counts,
    ...(learningCounts !== undefined ? { learningCounts } : {}),
    files,
  };
}

export function readBackupManifest(backupDir: string): BackupManifest {
  const manifestPath = join(resolve(backupDir), MANIFEST_FILE);
  if (!existsSync(manifestPath)) {
    throw new BackupError("backup.manifest_missing", `no ${MANIFEST_FILE} in ${backupDir}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as unknown;
  } catch (error) {
    throw new BackupError(
      "backup.manifest_invalid",
      `${MANIFEST_FILE} is not valid JSON: ${(error as Error).message}`,
    );
  }
  return parseBackupManifest(parsed);
}

function prepareOutDir(outDir: string, force: boolean | undefined): void {
  if (existsSync(outDir)) {
    const entries = readdirSync(outDir);
    if (entries.length > 0) {
      if (!force) {
        throw new BackupError(
          "backup.outdir_not_empty",
          `${outDir} is not empty (pass { force: true } to replace it)`,
        );
      }
      rmSync(outDir, { recursive: true, force: true });
    }
  }
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  chmodSync(outDir, 0o700);
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel.length > 0 && !rel.startsWith("..") && !rel.startsWith(sep);
}

function copyPrincipalFile(sourceDir: string, outDir: string, name: string): void {
  const source = join(sourceDir, name);
  if (!existsSync(source)) return;
  const destination = join(outDir, name);
  copyFileSync(source, destination);
  chmodSync(destination, 0o600);
}

function copyTree(sourceDir: string, destinationDir: string): void {
  mkdirSync(destinationDir, { recursive: true, mode: 0o700 });
  chmodSync(destinationDir, 0o700);
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    const source = join(sourceDir, entry.name);
    const destination = join(destinationDir, entry.name);
    if (entry.isDirectory()) {
      copyTree(source, destination);
      continue;
    }
    if (entry.isSymbolicLink()) {
      throw new BackupError("backup.symlink", `symlink ${source} is not supported in a backup`);
    }
    if (!entry.isFile()) continue;
    copyFileSync(source, destination);
    chmodSync(destination, statSync(source).mode & 0o777);
  }
}

function listFiles(root: string, dir = root, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      listFiles(root, full, out);
    } else if (entry.isFile()) {
      out.push(relative(root, full).split(sep).join("/"));
    }
  }
  return out;
}

async function describeFiles(root: string): Promise<BackupFileEntry[]> {
  const paths = listFiles(root)
    .filter((path) => path !== MANIFEST_FILE)
    .sort();
  const entries: BackupFileEntry[] = [];
  for (const path of paths) {
    const full = join(root, path.split("/").join(sep));
    const stat = statSync(full);
    entries.push({
      path,
      bytes: stat.size,
      mode: stat.mode & 0o777,
      sha256: await sha256File(full),
    });
  }
  return entries;
}

function dropStrayWalFiles(dbPath: string): void {
  for (const suffix of ["-wal", "-shm"]) {
    const stray = `${dbPath}${suffix}`;
    if (existsSync(stray)) rmSync(stray, { force: true });
  }
}

/**
 * Create a hot, consistent backup of `dataDir` in `outDir`.
 *
 * The caller may keep writing through its own engine connection: `VACUUM INTO`
 * resolves the WAL before copying. The resulting archive is self-describing
 * (`backup-manifest.json`) and byte-verifiable before any restore.
 */
export async function createBackup(
  dataDir: string,
  outDir: string,
  options: CreateBackupOptions = {},
): Promise<BackupResult> {
  const source = resolve(dataDir);
  const destination = resolve(outDir);
  const dbPath = join(source, DATABASE_FILE);
  if (!existsSync(dbPath)) {
    throw new BackupError("backup.db_missing", `${dbPath} does not exist`);
  }
  if (source === destination || isInside(source, destination)) {
    throw new BackupError(
      "backup.outdir_inside_data_dir",
      `${destination} must not be inside the source directory ${source}`,
    );
  }
  prepareOutDir(destination, options.force);

  const dbCopy = join(destination, DATABASE_FILE);
  const db = openDatabase(dbPath);
  try {
    // Parameter binding keeps paths with quotes/spaces safe. The snapshot is
    // a single committed view; the source may keep writing concurrently.
    db.prepare("VACUUM INTO ?").run(dbCopy);
  } finally {
    db.close();
  }
  chmodSync(dbCopy, 0o600);

  copyPrincipalFile(source, destination, "identity.json");
  copyPrincipalFile(source, destination, "curator.json");
  const receipts = join(source, "sync-receipts");
  if (existsSync(receipts)) {
    copyTree(receipts, join(destination, "sync-receipts"));
  }

  // Describe the archive from the snapshot itself: this is the only read that
  // is guaranteed consistent with the checksummed bytes, and it stays correct
  // even while the source writer keeps committing.
  const copyDb = openDatabase(dbCopy);
  let snapshot: SnapshotSummary;
  let learningCounts: Record<string, number>;
  try {
    snapshot = readSnapshot(copyDb);
    learningCounts = readLearningParityCounts(copyDb);
    copyDb.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    copyDb.close();
  }
  dropStrayWalFiles(dbCopy);

  const files = await describeFiles(destination);
  const createdAt = new Date(options.now ? options.now() : Date.now()).toISOString();
  const manifest: BackupManifest = {
    schema: BACKUP_SCHEMA,
    createdAt,
    sourceDataDir: source,
    sqliteVersion: snapshot.sqliteVersion,
    databaseFile: DATABASE_FILE,
    auditHeadHash: snapshot.auditHeadHash,
    counts: snapshot.counts,
    learningCounts,
    files,
  };
  const manifestPath = join(destination, MANIFEST_FILE);
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  chmodSync(manifestPath, 0o600);
  return { backupDir: destination, manifestPath, manifest };
}

/** Convenience digest used by CLI output and rehearsal reports. */
export function manifestDigest(manifest: BackupManifest): string {
  return sha256Hex(JSON.stringify(manifest));
}
