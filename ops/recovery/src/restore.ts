/**
 * Fail-closed restore of a `cortex/backup@2` archive with an unconditional
 * restore barrier and private sibling generation staging.
 *
 * The security property is explicit ordering:
 * 1. manifest parse + archive SHA-256/size verification (no target writes);
 * 2. read the ACTUAL current target ledger (tombstones by target id and
 *    normalized scoped value identity; continuity grants) read-only;
 * 3. stage every archive file plus preserved unmanaged target files into a
 *    private 0700 sibling generation;
 * 4. reopen the staged DB: verify audit chain/head/counts, caller parity,
 *    the current deletion-ledger barrier (refuse resurrecting deletions),
 *    reconcile grants against the current grant head, drop stale leases,
 *    rebuild from evidence and re-verify;
 * 5. re-check the barrier immediately before switch, quiesce SQLite, then
 *    atomically switch generations (rolling back to the previous safe
 *    generation on any switch failure).
 */

import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";

import {
  CortexEngine,
  normalizeClaimValueKey,
  normalizeValueKey,
  openDatabase,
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
  type RestoreLedgerTombstone,
  type RestoredActiveRecord,
} from "./p97-derived-parity.ts";

export type RestoreMode = "serving" | "historical" | "historical-inspection";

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
  /**
   * `"serving"` (default) serves the restored generation; `"historical"` (or
   * `"historical-inspection"`) explicitly restores a non-serving inspection
   * generation (`result.serving === false`).
   */
  mode?: RestoreMode;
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
  /** False only for explicit historical non-serving inspection restores. */
  serving: boolean;
}

export class RestoreError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "RestoreError";
    this.code = code;
  }
}

interface CurrentGrant {
  scopeId: string;
  principal: string;
  grantedAt: number;
  revokedAt: number | null;
}

interface CurrentTargetLedger {
  hasHead: boolean;
  tombstones: RestoreLedgerTombstone[];
  grants: CurrentGrant[];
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

function ensureEmpty(targetDir: string, force: boolean | undefined): boolean {
  if (!existsSync(targetDir)) return false;
  if (!statSync(targetDir).isDirectory()) {
    throw new RestoreError("restore.target_not_directory", `${targetDir} is not a directory`);
  }
  if (force) return true;
  if (readdirSync(targetDir).length > 0) {
    throw new RestoreError(
      "restore.target_not_empty",
      `${targetDir} is not empty (pass { force: true } to overwrite)`,
    );
  }
  return true;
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

function copyTreeInto(sourceDir: string, destinationDir: string): void {
  if (!existsSync(sourceDir)) return;
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    const source = join(sourceDir, entry.name);
    const destination = join(destinationDir, entry.name);
    if (entry.isDirectory()) {
      mkdirSync(destination, { recursive: true, mode: 0o700 });
      chmodSync(destination, statSync(source).mode & 0o777);
      copyTreeInto(source, destination);
    } else if (entry.isFile()) {
      copyFileSync(source, destination);
      chmodSync(destination, statSync(source).mode & 0o777);
    }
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
 * Capture the actual current target deletion ledger and continuity grants
 * without mutating the target: copy the SQLite file + sidecars to a temp
 * directory and inspect that copy read-only.
 */
function captureCurrentLedger(targetDir: string): CurrentTargetLedger | undefined {
  const dbPath = join(targetDir, DATABASE_FILE);
  if (!existsSync(dbPath)) return undefined;
  const tempDir = mkdtempSync(join(tmpdir(), "cortex-restore-current-ledger-"));
  try {
    for (const name of [DATABASE_FILE, `${DATABASE_FILE}-wal`, `${DATABASE_FILE}-shm`] as const) {
      const source = join(targetDir, name);
      if (existsSync(source)) copyFileSync(source, join(tempDir, name));
    }
    const db = openDatabase(join(tempDir, DATABASE_FILE));
    try {
      const table = (name: string): boolean =>
        db
          .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
          .get<{ present: number | bigint }>(name) !== undefined;
      const hasHead = table("audit_log");
      const tombstones: RestoreLedgerTombstone[] = [];
      if (table("tombstones")) {
        const rows = db
          .prepare(
            "SELECT id, scope_id, value_hash, target_id, reason, signed_by, signature, created_at, seq FROM tombstones ORDER BY seq",
          )
          .all<{
            id: string;
            scope_id: string;
            value_hash: string;
            target_id: string | null;
            reason: string;
            signed_by: string;
            signature: string;
            created_at: number;
            seq: number;
          }>();
        for (const row of rows) {
          tombstones.push({
            id: row.id,
            scopeId: row.scope_id,
            valueHash: row.value_hash,
            targetId: row.target_id,
            reason: row.reason,
            signedBy: row.signed_by,
            signature: row.signature,
            createdAt: Number(row.created_at),
            seq: Number(row.seq),
          });
        }
      }
      const grants: CurrentGrant[] = [];
      if (table("continuity_grants")) {
        const rows = db
          .prepare(
            "SELECT scope_id, principal, granted_at, revoked_at FROM continuity_grants ORDER BY scope_id, principal",
          )
          .all<{
            scope_id: string;
            principal: string;
            granted_at: number;
            revoked_at: number | null;
          }>();
        for (const row of rows) {
          grants.push({
            scopeId: row.scope_id,
            principal: row.principal,
            grantedAt: Number(row.granted_at),
            revokedAt: row.revoked_at === null ? null : Number(row.revoked_at),
          });
        }
      }
      return { hasHead, tombstones, grants };
    } finally {
      db.close();
    }
  } catch (error) {
    // An existing target ledger that cannot be read must fail closed: silently
    // returning undefined would skip the deletion barrier entirely.
    if (error instanceof RestoreError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new RestoreError(
      "restore.current_ledger_unreadable",
      `failed to read existing target deletion ledger at ${dbPath}: ${message}`,
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function collectRestoredActiveRecords(engine: CortexEngine): RestoredActiveRecord[] {
  const records: RestoredActiveRecord[] = [];
  for (const scope of engine.listScopes()) {
    for (const row of engine.listEvidence(scope.id, true, true)) {
      if (row.status !== "active") continue;
      records.push({
        scopeId: scope.id,
        id: row.id,
        kind: "evidence",
        ...(row.content !== null ? { normalizedValueHash: normalizeValueKey(row.content) } : {}),
      });
    }
    for (const belief of engine.listBeliefs(scope.id, true)) {
      if (belief.standing === "retracted" || belief.standing === "superseded") continue;
      if (belief.expiredAt !== undefined) continue;
      const claimValueHash = normalizeClaimValueKey(belief.claimKey, belief.content);
      const contentValueHash = normalizeValueKey(belief.content);
      const normalizedValueHashes = [
        ...new Set([claimValueHash, contentValueHash].filter((hash) => hash.length > 0)),
      ];
      records.push({
        scopeId: scope.id,
        id: belief.id,
        kind: "belief",
        normalizedValueHash: claimValueHash,
        normalizedValueHashes,
      });
    }
  }
  return records;
}

interface BarrierConflictPair {
  tombstone: RestoreLedgerTombstone;
  active: RestoredActiveRecord;
  description: string;
}

function barrierConflictPairs(
  tombstones: readonly RestoreLedgerTombstone[],
  restoredActive: readonly RestoredActiveRecord[],
): BarrierConflictPair[] {
  const pairs: BarrierConflictPair[] = [];
  for (const tombstone of tombstones) {
    const targetId =
      typeof tombstone.targetId === "string" && tombstone.targetId.length > 0
        ? tombstone.targetId
        : undefined;
    for (const active of restoredActive) {
      if (active.scopeId !== tombstone.scopeId) continue;
      const targetMatch = targetId !== undefined && active.id === targetId;
      const activeHashes = [
        ...(typeof active.normalizedValueHash === "string"
          ? [active.normalizedValueHash]
          : []),
        ...(active.normalizedValueHashes ?? []),
      ];
      const valueMatch = activeHashes.some(
        (hash) => hash.length > 0 && hash === tombstone.valueHash,
      );
      if (targetMatch || valueMatch) {
        pairs.push({
          tombstone,
          active,
          description:
            `scope ${tombstone.scopeId}: tombstone ${tombstone.id ?? tombstone.valueHash} ` +
            `(${targetMatch ? `target_id ${targetId}` : `normalized value ${tombstone.valueHash}`}) ` +
            `would resurrect restored active ${active.kind ?? "record"} ${active.id}`,
        });
      }
    }
  }
  // Deduplicate by tombstone+active identity.
  const seen = new Set<string>();
  return pairs.filter((pair) => {
    const key = `${pair.tombstone.scopeId}\u0000${pair.tombstone.id ?? pair.tombstone.valueHash}\u0000${pair.active.kind ?? ""}\u0000${pair.active.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * When a current tombstone is already present in the restored archive ledger
 * (recent backup), reconcile a conflicting restored active row by withdrawing
 * it in the staged generation. Returns the retracted record ids.
 */
function reconcileConflictingActiveRecords(
  engine: CortexEngine,
  pairs: readonly BarrierConflictPair[],
): Set<string> {
  const retracted = new Set<string>();
  const now = Date.now();
  for (const pair of pairs) {
    const active = pair.active;
    if (retracted.has(active.id)) continue;
    retracted.add(active.id);
    if (active.kind === "belief") {
      const row = engine.getBeliefRow(active.id);
      if (!row) continue;
      engine.writeGateway.updateBelief(active.id, { standing: "retracted", expiredAt: now });
      engine.writeGateway.deleteBeliefFts(active.id);
      engine.writeGateway.deleteVector(active.id);
      engine.writeGateway.deleteEntityLinksBySubject(active.scopeId, "belief", active.id);
      engine.writeGateway.deleteRelationsByBelief(active.id);
      engine.writeGateway.deleteAutoEntityLinksForOwner(active.id);
    } else {
      const row = engine.getEvidenceRow(active.id);
      if (!row) continue;
      if (Number(row.crypto_shred ?? 0) === 1) {
        const decoded = engine.getEvidence(active.id);
        void decoded;
        engine.writeGateway.wipeEvidencePayload(active.id);
      }
      engine.writeGateway.setEvidenceRetracted(active.id, now);
      engine.writeGateway.deleteEvidenceFts(active.id);
      engine.writeGateway.deleteVector(active.id);
      engine.writeGateway.deleteAutoEntityLinksForOwner(active.id);
    }
  }
  return retracted;
}

function reconcileGrantsAgainstCurrent(
  engine: CortexEngine,
  current: CurrentTargetLedger,
): void {
  if (!current.hasHead) return;
  const table = engine.writeGateway.get<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'continuity_grants'",
    [],
  );
  const currentByKey = new Map<string, CurrentGrant>();
  for (const grant of current.grants) {
    currentByKey.set(`${grant.scopeId}\u0000${grant.principal}`, grant);
  }
  if (table) {
    const staged = engine.writeGateway.all<{
      scope_id: string;
      principal: string;
      revoked_at: number | null;
    }>("SELECT scope_id, principal, revoked_at FROM continuity_grants ORDER BY scope_id, principal", []);
    for (const row of staged) {
      const currentGrant = currentByKey.get(`${row.scope_id}\u0000${row.principal}`);
      if (!currentGrant || currentGrant.revokedAt !== null) {
        engine.revokeContinuity(row.scope_id, row.principal);
      }
    }
  }
  for (const grant of current.grants) {
    if (grant.revokedAt === null) {
      if (!engine.hasContinuityGrant(grant.scopeId, grant.principal)) {
        engine.grantContinuity(grant.scopeId, grant.principal);
      }
    } else if (engine.hasContinuityGrant(grant.scopeId, grant.principal)) {
      engine.revokeContinuity(grant.scopeId, grant.principal);
    }
  }
}

function mergeCurrentTombstones(engine: CortexEngine, current: CurrentTargetLedger): void {
  if (!current.hasHead || current.tombstones.length === 0) return;
  const table = engine.writeGateway.get<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tombstones'",
    [],
  );
  if (!table) return;
  for (const tombstone of current.tombstones) {
    if (
      !tombstone.id ||
      !tombstone.signedBy ||
      !tombstone.signature ||
      typeof tombstone.valueHash !== "string"
    ) {
      continue;
    }
    // A current tombstone signed by a principal absent from the restored DB
    // cannot be verified there; copying it would break the audit chain.
    if (!engine.getPrincipal(tombstone.signedBy)) continue;
    engine.writeGateway.upsertImportedTombstone({
      id: tombstone.id,
      scopeId: tombstone.scopeId,
      valueHash: tombstone.valueHash,
      ...(typeof tombstone.targetId === "string" && tombstone.targetId.length > 0
        ? { targetId: tombstone.targetId }
        : {}),
      reason: tombstone.reason ?? "current ledger reconciliation",
      signedBy: tombstone.signedBy,
      signature: tombstone.signature,
      createdAt: tombstone.createdAt ?? 0,
      seq: tombstone.seq ?? 0,
    });
  }
}

function dropStaleLeases(engine: CortexEngine): void {
  const table = engine.writeGateway.get<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'work_orders'",
    [],
  );
  if (!table) return;
  const now = Date.now();
  engine.writeGateway.run(
    `UPDATE work_orders
        SET lease_owner = NULL,
            lease_expires_at = NULL,
            status = CASE
              WHEN status = 'claimed' AND attempt < 3 THEN 'open'
              WHEN status = 'claimed' THEN 'failed'
              ELSE status
            END,
            failure_code = CASE
              WHEN status = 'claimed' AND attempt >= 3 THEN 'work_order.exhausted'
              ELSE failure_code
            END,
            next_eligible_at = CASE
              WHEN status = 'claimed' THEN 0
              ELSE next_eligible_at
            END,
            updated_at = ?
      WHERE lease_owner IS NOT NULL OR lease_expires_at IS NOT NULL OR status = 'claimed'`,
    [now],
  );
}

function switchGeneration(stageDir: string, targetDir: string): void {
  if (!existsSync(targetDir)) {
    renameSync(stageDir, targetDir);
    return;
  }
  const parent = dirname(targetDir);
  const previous = join(
    parent,
    `.${basename(targetDir)}.restore-prev-${process.pid}-${restoreCounter++}`,
  );
  renameSync(targetDir, previous);
  try {
    renameSync(stageDir, targetDir);
  } catch (error) {
    try {
      if (!existsSync(targetDir) && existsSync(previous)) {
        renameSync(previous, targetDir);
      }
    } catch {
      /* best-effort rollback preserves the previous generation */
    }
    throw error;
  }
  rmSync(previous, { recursive: true, force: true });
}

/**
 * Restore a backup into `targetDir`.
 *
 * The archive and semantic verification happen in a private 0700 sibling
 * staging generation; the live target is untouched until every check passes
 * and the generation switch succeeds atomically.
 */
export async function restoreBackup(
  backupDir: string,
  targetDir: string,
  options: RestoreOptions = {},
): Promise<RestoreResult> {
  const source = resolve(backupDir);
  const target = resolve(targetDir);
  const historical =
    options.mode === "historical" || options.mode === "historical-inspection";
  const serving = !historical;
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
  const targetExisted = ensureEmpty(target, options.force);
  const currentLedger = targetExisted ? captureCurrentLedger(target) : undefined;

  const parent = dirname(target);
  mkdirSync(parent, { recursive: true });
  const stage = join(
    parent,
    `.${basename(target)}.restore-stage-${process.pid}-${restoreCounter++}`,
  );
  let switched = false;
  try {
    mkdirSync(stage, { recursive: true, mode: 0o700 });
    chmodSync(stage, 0o700);
    // Preserve unmanaged existing target files across a forced switch (and
    // surface deterministic mid-copy collisions on pre-existing paths).
    if (targetExisted) copyTreeInto(target, stage);

    const planByPath = new Map(plan.files.map((file) => [file.path, file]));
    for (const entry of manifest.files) {
      const relativePath = safeRelativePath(entry.path);
      const planned = planByPath.get(entry.path);
      if (planned === undefined) {
        throw new RestoreError("restore.plan_mismatch", `${entry.path} missing from restore plan`);
      }
      atomicRestore(join(source, relativePath), join(stage, relativePath), entry.mode);
    }

    const dbPath = join(stage, safeRelativePath(manifest.databaseFile));
    if (!existsSync(dbPath)) {
      throw new RestoreError("restore.db_missing", `${dbPath} is missing after restore`);
    }
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      rmSync(`${dbPath}${suffix}`, { force: true });
    }

    const engine = new CortexEngine({ dbPath, warmScaleFastpath: false });
    let restoredActive: RestoredActiveRecord[] = [];
    let verification: RestoreVerification | undefined;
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

      verification = {
        verifyAuditChain: chain,
        counts: snapshot.counts,
      };

      // Caller-supplied and manifest parity (always runs; missing learning
      // counts are unknown, never a reason to skip tombstone reconciliation).
      const parityOptions = {
        ...(options.disposableTables !== undefined
          ? { disposableTables: options.disposableTables }
          : {}),
        ...(options.laterTombstoneIds !== undefined
          ? { laterTombstoneIds: options.laterTombstoneIds }
          : {}),
        ...(options.restoredActiveIds !== undefined
          ? { restoredActiveIds: options.restoredActiveIds }
          : {}),
      };
      const beforeCounts = manifest.learningCounts ?? {};
      const afterCounts =
        manifest.learningCounts !== undefined ? readLearningParityCounts(engine.db) : {};
      const parity = verifyDerivedRestoreParity(beforeCounts, afterCounts, parityOptions);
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

      // Unconditional barrier against the actual current target deletion
      // ledger: target ids + normalized scoped value identities. `force` never
      // waives it, and older archives without learningCounts run identically.
      restoredActive = collectRestoredActiveRecords(engine);
      if (currentLedger?.hasHead) {
        const stagedTombstones = new Set<string>();
        if (
          engine.writeGateway.get<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tombstones'",
            [],
          )
        ) {
          for (const row of engine.writeGateway.all<{
            id: string;
            scope_id: string;
            value_hash: string;
          }>("SELECT id, scope_id, value_hash FROM tombstones", [])) {
            stagedTombstones.add(`id:${row.id}`);
            stagedTombstones.add(`value:${row.scope_id}\u0000${row.value_hash}`);
          }
        }
        const pairs = barrierConflictPairs(currentLedger.tombstones, restoredActive);
        const absentConflicts: BarrierConflictPair[] = [];
        const presentConflicts: BarrierConflictPair[] = [];
        for (const pair of pairs) {
          const tombstone = pair.tombstone;
          const present =
            (tombstone.id !== undefined && stagedTombstones.has(`id:${tombstone.id}`)) ||
            stagedTombstones.has(`value:${tombstone.scopeId}\u0000${tombstone.valueHash}`);
          if (present) presentConflicts.push(pair);
          else absentConflicts.push(pair);
        }
        if (absentConflicts.length > 0) {
          throw new RestoreError(
            "restore.barrier_tombstone_conflict",
            `restore barrier refused resurrection against current deletion ledger ` +
              `(tombstone target/normalized value conflict): ${absentConflicts
                .map((pair) => pair.description)
                .join("; ")}`,
          );
        }
        if (presentConflicts.length > 0) {
          const reconciled = reconcileConflictingActiveRecords(engine, presentConflicts);
          restoredActive = restoredActive.filter((record) => !reconciled.has(record.id));
        }
        reconcileGrantsAgainstCurrent(engine, currentLedger);
        mergeCurrentTombstones(engine, currentLedger);
      }
      dropStaleLeases(engine);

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

      // Final pre-switch re-check: a deletion or revocation introduced between
      // post-rebuild verification and the switch is still detected.
      if (targetExisted) {
        const latestLedger = captureCurrentLedger(target);
        if (latestLedger?.hasHead) {
          const conflicts = barrierConflictPairs(latestLedger.tombstones, restoredActive);
          if (conflicts.length > 0) {
            throw new RestoreError(
              "restore.barrier_tombstone_conflict",
              `restore barrier refused resurrection before switch: ${conflicts
                .map((pair) => pair.description)
                .join("; ")}`,
            );
          }
          reconcileGrantsAgainstCurrent(engine, latestLedger);
        }
      }

      dropStaleLeases(engine);
      try {
        engine.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      } catch {
        /* checkpoint is best-effort; sidecars are removed below */
      }
      for (const suffix of ["-wal", "-shm", "-journal"]) {
        rmSync(`${dbPath}${suffix}`, { force: true });
      }
      engine.close();
    } catch (error) {
      try {
        engine.close();
      } catch {
        /* already closed */
      }
      throw error;
    }

    for (const suffix of ["-wal", "-shm", "-journal"]) {
      rmSync(`${dbPath}${suffix}`, { force: true });
    }
    chmodSync(stage, 0o700);
    switchGeneration(stage, target);
    switched = true;
    if (verification === undefined) {
      throw new RestoreError("restore.verify_failed", "restore verification did not run");
    }
    return { targetDir: target, manifest, verification, plan, serving };
  } finally {
    if (!switched) rmSync(stage, { recursive: true, force: true });
  }
}

/** Re-exported so callers can name the manifest file without importing paths. */
export { MANIFEST_FILE, DATABASE_FILE };
