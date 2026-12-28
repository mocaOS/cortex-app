/**
 * Fail-closed restore of a `cortex/backup@2` archive.
 *
 * Order matters and is the security property: every file in the manifest is
 * hashed and compared *before* `targetDir` is touched, so a tampered or
 * truncated backup produces a non-zero error with zero writes. Only after the
 * bytes verify are files published atomically (temp file + rename), and only
 * after that is the restored database reopened via `CortexEngine` to replay
 * the audit chain and rebuild-from-evidence verification.
 */

import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

import {
  CortexEngine,
  planFastRestoreBatches,
  type FastRestorePlan,
  type RebuildResult,
  type VerifyAuditResult,
} from "@mocaos/cortex-core";

import {
  countsEqual,
  DATABASE_FILE,
  MANIFEST_FILE,
  readBackupManifest,
  readSnapshot,
  sha256File,
  type BackupCounts,
  type BackupManifest,
} from "./backup.ts";
import {
  readLearningParityCounts,
  verifyDerivedRestoreParity,
  type DerivedRestoreParityResult,
} from "./p97-derived-parity.ts";

export interface RestoreOptions {
  /** Overwrite a non-empty target directory. Default: refuse. */
  force?: boolean;
  /** Run the rebuild-from-evidence cross-check after the audit replay. Default: true. */
  rebuild?: boolean;
  /** Derived tables whose counts may legitimately rebuild after restore. */
  disposableTables?: readonly string[];
  /** Tombstone ids created after the backup snapshot. */
  laterTombstoneIds?: readonly string[];
  /** Ids active in the restored snapshot for tombstone reconciliation. */
  restoredActiveIds?: readonly string[];
}

export interface RestoreVerification {
  verifyAuditChain: VerifyAuditResult;
  counts: BackupCounts;
  derivedParity?: DerivedRestoreParityResult;
  rebuild?: RebuildResult;
  postRebuild?: VerifyAuditResult;
}

export interface RestoreResult {
  targetDir: string;
  manifest: BackupManifest;
  verification: RestoreVerification;
  /** Deterministic chunked restore plan used for the archive publish + rebuild. */
  plan?: FastRestorePlan;
}

export class RestoreError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "RestoreError";
    this.code = code;
  }
}

function safeRelativePath(entryPath: string): string {
  if (
    entryPath.length === 0 ||
    entryPath.startsWith("/") ||
    entryPath.startsWith("\\") ||
    /^[a-zA-Z]:/.test(entryPath)
  ) {
    throw new RestoreError("restore.unsafe_path", `manifest path ${entryPath} is absolute`);
  }
  const parts = entryPath.split("/");
  if (parts.some((part) => part.length === 0 || part === "." || part === "..")) {
    throw new RestoreError("restore.unsafe_path", `manifest path ${entryPath} is not normalized`);
  }
  return parts.join(sep);
}

/** Hash-and-size check every archived file. Throws before any target write. */
async function verifyArchive(backupDir: string, manifest: BackupManifest): Promise<void> {
  const root = resolve(backupDir);
  const issues: string[] = [];
  const seen = new Set<string>();
  for (const entry of manifest.files) {
    let relativePath: string;
    try {
      relativePath = safeRelativePath(entry.path);
    } catch (error) {
      issues.push((error as Error).message);
      continue;
    }
    if (seen.has(relativePath)) {
      issues.push(`${entry.path}: duplicated in manifest`);
      continue;
    }
    seen.add(relativePath);
    const full = join(root, relativePath);
    if (!existsSync(full)) {
      issues.push(`${entry.path}: missing from archive`);
      continue;
    }
    const stat = statSync(full);
    if (!stat.isFile()) {
      issues.push(`${entry.path}: not a regular file`);
      continue;
    }
    if (stat.size !== entry.bytes) {
      issues.push(`${entry.path}: size ${stat.size} != manifest ${entry.bytes}`);
      continue;
    }
    const digest = await sha256File(full);
    if (digest !== entry.sha256) {
      issues.push(`${entry.path}: sha256 ${digest} != manifest ${entry.sha256}`);
    }
  }
  if (issues.length > 0) {
    throw new RestoreError(
      "restore.checksum_failed",
      `backup verification failed before restore: ${issues.join("; ")}`,
    );
  }
  if (!manifest.files.some((entry) => entry.path === manifest.databaseFile)) {
    throw new RestoreError(
      "restore.checksum_failed",
      `archive does not contain its declared database ${manifest.databaseFile}`,
    );
  }
}

function ensureEmpty(targetDir: string, force: boolean | undefined): void {
  if (!existsSync(targetDir)) return;
  if (!statSync(targetDir).isDirectory()) {
    throw new RestoreError("restore.target_not_directory", `${targetDir} is not a directory`);
  }
  if (force) return;
  if (readdirSync(targetDir).length > 0) {
    throw new RestoreError(
      "restore.target_not_empty",
      `${targetDir} is not empty (pass { force: true } to overwrite)`,
    );
  }
}

let restoreCounter = 0;

/** Publish one file atomically: copy to a sibling temp file, then rename. */
function atomicRestore(source: string, destination: string, mode: number): void {
  const dir = dirname(destination);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temporary = join(
    dir,
    `.${basename(destination)}.restore-${process.pid}-${restoreCounter++}.tmp`,
  );
  try {
    copyFileSync(source, temporary);
    chmodSync(temporary, mode);
    renameSync(temporary, destination);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

function compareSnapshot(manifest: BackupManifest, actual: BackupCounts): string[] {
  const issues: string[] = [];
  for (const key of Object.keys(actual) as Array<keyof BackupCounts>) {
    if (actual[key] !== manifest.counts[key]) {
      issues.push(`${key}: restored ${actual[key]} != manifest ${manifest.counts[key]}`);
    }
  }
  if (!countsEqual(actual, manifest.counts)) {
    return issues.length > 0 ? issues : ["record counts differ from manifest"];
  }
  return issues;
}

/**
 * Restore a backup into `targetDir`.
 *
 * Fail-closed sequence:
 * 1. manifest parse + schema validation,
 * 2. SHA-256/size verification of every file (no target writes on failure),
 * 3. non-empty target refusal unless `{ force: true }`,
 * 4. atomic per-file restore,
 * 5. `CortexEngine` reopen: `verifyAuditChain()` head hash + counts must equal
 *    the manifest, then `rebuildFromEvidence()` and a second chain replay.
 */
export async function restoreBackup(
  backupDir: string,
  targetDir: string,
  options: RestoreOptions = {},
): Promise<RestoreResult> {
  const source = resolve(backupDir);
  const target = resolve(targetDir);
  const manifest = readBackupManifest(source);
  const plan = planFastRestoreBatches(
    {
      databaseFile: manifest.databaseFile,
      auditHeadHash: manifest.auditHeadHash,
      counts: { ...manifest.counts },
      files: manifest.files,
    },
    { batchSize: 2_048 },
  );
  await verifyArchive(source, manifest);
  ensureEmpty(target, options.force);

  mkdirSync(target, { recursive: true, mode: 0o700 });
  chmodSync(target, 0o700);
  const planByPath = new Map(plan.files.map((file) => [file.path, file]));
  for (const entry of manifest.files) {
    const relativePath = safeRelativePath(entry.path);
    const planned = planByPath.get(entry.path);
    if (planned === undefined) {
      throw new RestoreError("restore.plan_mismatch", `${entry.path} missing from restore plan`);
    }
    atomicRestore(join(source, relativePath), join(target, relativePath), entry.mode);
  }

  const dbPath = join(target, safeRelativePath(manifest.databaseFile));
  if (!existsSync(dbPath)) {
    throw new RestoreError("restore.db_missing", `${dbPath} is missing after restore`);
  }
  // A forced restore over an existing directory may leave SQLite sidecars that
  // belong to the *old* database; replaying them against the new file would
  // corrupt it. The archive is a quiesced snapshot, so they must go.
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    rmSync(`${dbPath}${suffix}`, { force: true });
  }
  const engine = new CortexEngine({ dbPath, warmScaleFastpath: false });
  try {
    for (const pragma of plan.pragmas) {
      try {
        engine.db.exec(pragma);
      } catch {
        // Connection-level tuning pragmas are best-effort.
      }
    }
    const chain = engine.verifyAuditChain();
    const snapshot = readSnapshot(engine.db);
    const issues: string[] = [];
    if (!chain.ok) {
      issues.push(`audit chain invalid: ${chain.failures.join("; ")}`);
    }
    if (chain.headHash !== manifest.auditHeadHash) {
      issues.push(`audit head ${chain.headHash} != manifest ${manifest.auditHeadHash}`);
    }
    issues.push(...compareSnapshot(manifest, snapshot.counts));
    if (issues.length > 0) {
      throw new RestoreError(
        "restore.verify_failed",
        `restored database does not match the manifest: ${issues.join("; ")}`,
      );
    }

    const verification: RestoreVerification = {
      verifyAuditChain: chain,
      counts: snapshot.counts,
    };
    if (manifest.learningCounts !== undefined) {
      const parity = verifyDerivedRestoreParity(
        manifest.learningCounts,
        readLearningParityCounts(engine.db),
        {
          ...(options.disposableTables !== undefined
            ? { disposableTables: options.disposableTables }
            : {}),
          ...(options.laterTombstoneIds !== undefined
            ? { laterTombstoneIds: options.laterTombstoneIds }
            : {}),
          ...(options.restoredActiveIds !== undefined
            ? { restoredActiveIds: options.restoredActiveIds }
            : {}),
        },
      );
      verification.derivedParity = parity;
      if (!parity.ok) {
        throw new RestoreError(
          "restore.parity_failed",
          `restored learning state failed parity check: ${[
            ...parity.mismatches,
            ...parity.resurrectedTombstones.map((id) => `resurrected tombstone ${id}`),
          ].join("; ")}`,
        );
      }
    }
    if (options.rebuild !== false) {
      verification.rebuild = await engine.rebuildFromEvidence();
      verification.postRebuild =
        verification.rebuild.tombstoneBlocked === 0
          ? engine.verifyAuditChain({
              mode: "incremental",
              sinceSeq: chain.auditEntries,
            })
          : engine.verifyAuditChain();
      if (!verification.postRebuild.ok) {
        throw new RestoreError(
          "restore.rebuild_invalid",
          `audit chain broke after rebuild: ${verification.postRebuild.failures.join("; ")}`,
        );
      }
      if (verification.rebuild.auditHash.length === 0) {
        throw new RestoreError("restore.rebuild_invalid", "rebuild did not append an audit entry");
      }
      if (manifest.learningCounts !== undefined) {
        const postParity = verifyDerivedRestoreParity(
          manifest.learningCounts,
          readLearningParityCounts(engine.db),
          {
            disposableTables: [
              ...(options.disposableTables ?? []),
              "p65_living_pages",
            ],
            ...(options.laterTombstoneIds !== undefined
              ? { laterTombstoneIds: options.laterTombstoneIds }
              : {}),
            ...(options.restoredActiveIds !== undefined
              ? { restoredActiveIds: options.restoredActiveIds }
              : {}),
          },
        );
        verification.derivedParity = postParity;
        if (!postParity.ok) {
          throw new RestoreError(
            "restore.parity_failed",
            `learning parity failed after rebuild: ${[
              ...postParity.mismatches,
              ...postParity.resurrectedTombstones.map((id) => `resurrected tombstone ${id}`),
            ].join("; ")}`,
          );
        }
      }
    }
    return { targetDir: target, manifest, verification, plan };
  } finally {
    engine.close();
  }
}

/** Re-exported so callers can name the manifest file without importing paths. */
export { MANIFEST_FILE, DATABASE_FILE };
