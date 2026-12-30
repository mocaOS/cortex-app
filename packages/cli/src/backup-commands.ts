/**
 * `cortex backup` and `cortex restore` — operator-facing wrappers around
 * `@mocaos/cortex-recovery`'s hot `VACUUM INTO` backup and fail-closed restore.
 *
 * The handlers are deliberately self-contained (`argv` + optional `io`) so
 * `commands.ts` can wire them in a handful of lines without a cycle:
 *
 *   - `cortex backup --dir <dataDir> --out <backupDir> [--force] [--verify] [--json]`
 *   - `cortex restore --from <backupDir> --target <restoreDir> [--force] [--verify] [--json]`
 *
 * Fail-closed discipline:
 *   1. `restore` verifies the whole archive (SHA-256/size for every manifest
 *      file) AND replays the audit chain against the manifest head hash and
 *      record counts *before* touching `--target`;
 *   2. a checksum mismatch, manifest/audit mismatch or corrupt archive throws
 *      a typed `BackupError` / `RestoreError` (with `.code`) and writes nothing.
 *
 * Both commands report structured timings (`elapsedMs`, `dbBytes`,
 * `throughputMbPerSec`) plus `auditValid` and `checksumsOk`.
 */

import { existsSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";

import { CortexEngine } from "@mocaos/cortex-core";
import {
  BackupError,
  RestoreError,
  createBackup,
  manifestDigest,
  readBackupManifest,
  readSnapshot,
  restoreBackup,
  sha256File,
  type BackupCounts,
  type BackupManifest,
} from "@mocaos/cortex-recovery";

import { UsageError } from "./errors.ts";
import { resolveDataDir } from "./identity.ts";

export interface BackupCliIo {
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
  env?: Record<string, string | undefined>;
}

/** Shape `commands.ts` dispatches: structured data + rendered text + exit code. */
export interface BackupCommandOutcome {
  data: Record<string, unknown>;
  text: string;
  exitCode: number;
}

export interface VerifyBackupResult {
  backupDir: string;
  manifest: BackupManifest;
  checksumsOk: boolean;
  auditValid: boolean;
  integrityOk: boolean;
  issues: string[];
  dbBytes: number;
  filesChecked: number;
  manifestDigest: string;
}

const BACKUP_USAGE = `Usage: cortex backup --dir <dataDir> --out <backupDir> [--force] [--verify] [--json]

Hot, consistent backup of a Cortex data directory via SQLite VACUUM INTO.
  --dir <dataDir>     source data directory (default: CORTEX_DATA_DIR or ~/.cortex)
  --out <backupDir>   destination backup directory (must be empty unless --force)
  --force             replace an existing non-empty --out directory
  --verify            verify manifest checksums and the audit chain after backup
  --json              machine-readable output`;

const RESTORE_USAGE = `Usage: cortex restore --from <backupDir> --target <restoreDir> [--force] [--verify] [--json]

Fail-closed restore of a cortex/backup@2 archive.
  --from <backupDir>    backup directory containing backup-manifest.json
  --target <restoreDir> destination data directory (must be empty unless --force)
  --force               overwrite a non-empty --target directory
  --historical          restore as a non-serving historical inspection generation
  --verify              verify checksums and the audit chain before restoring
  --json                machine-readable output`;

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

function round(value: number, digits = 3): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function throughputMbPerSec(bytes: number, elapsedMs: number): number {
  if (!(elapsedMs > 0) || !(bytes > 0)) return 0;
  return round(bytes / (1024 * 1024) / (elapsedMs / 1000), 3);
}

function safeRelativeParts(entryPath: string): string[] | undefined {
  if (
    entryPath.length === 0 ||
    entryPath.startsWith("/") ||
    entryPath.startsWith("\\") ||
    /^[a-zA-Z]:/.test(entryPath)
  ) {
    return undefined;
  }
  const parts = entryPath.split("/");
  if (parts.some((part) => part.length === 0 || part === "." || part === "..")) {
    return undefined;
  }
  return parts;
}

interface ParsedBackupArgv {
  positionals: string[];
  values: Map<string, string>;
  booleans: Set<string>;
}

const VALUE_FLAGS = new Set(["dir", "out", "from", "target"]);
const BOOLEAN_FLAGS = new Set(["verify", "json", "force", "help", "historical"]);

function normalizeFlagName(name: string): string {
  return name
    .replace(/^--/u, "")
    .replace(/([a-z0-9])([A-Z])/gu, "$1-$2")
    .toLowerCase();
}

function parseBackupArgv(argv: string[], command: "backup" | "restore"): ParsedBackupArgv {
  const tokens = [...argv];
  if (tokens[0] === command) tokens.shift();
  const values = new Map<string, string>();
  const booleans = new Set<string>();
  const positionals: string[] = [];
  let stopParsing = false;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] as string;
    if (stopParsing) {
      positionals.push(token);
      continue;
    }
    if (token === "--") {
      stopParsing = true;
      continue;
    }
    if (token.startsWith("--")) {
      const body = token.slice(2);
      const eq = body.indexOf("=");
      if (eq >= 0) {
        const rawName = body.slice(0, eq);
        const name = normalizeFlagName(rawName);
        const value = body.slice(eq + 1);
        if (BOOLEAN_FLAGS.has(name)) {
          const lowered = value.trim().toLowerCase();
          if (lowered === "true" || lowered === "1" || lowered === "yes") {
            booleans.add(name);
          } else if (lowered === "false" || lowered === "0" || lowered === "no") {
            booleans.delete(name);
          } else {
            throw new UsageError(`--${name} accepts true or false`);
          }
          continue;
        }
        if (!VALUE_FLAGS.has(name)) {
          throw new UsageError(`${command}: unknown option --${name}`);
        }
        values.set(name, value);
        continue;
      }
      const name = normalizeFlagName(body);
      if (BOOLEAN_FLAGS.has(name)) {
        booleans.add(name);
        continue;
      }
      if (!VALUE_FLAGS.has(name)) {
        throw new UsageError(`${command}: unknown option --${name}`);
      }
      const next = tokens[index + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new UsageError(`${command}: option --${name} requires a value`);
      }
      values.set(name, next);
      index += 1;
      continue;
    }
    if (token === "-h") {
      booleans.add("help");
      continue;
    }
    if (token === "-j") {
      booleans.add("json");
      continue;
    }
    if (token.startsWith("-") && token.length > 1) {
      throw new UsageError(`${command}: unknown option ${token}`);
    }
    positionals.push(token);
  }
  return { positionals, values, booleans };
}

function emitToIo(
  io: BackupCliIo | undefined,
  outcome: BackupCommandOutcome,
  wantsJson: boolean,
): void {
  if (!io?.stdout) return;
  if (wantsJson) io.stdout(`${JSON.stringify(outcome.data)}\n`);
  else if (outcome.text.length > 0) io.stdout(`${outcome.text}\n`);
}

// ---------------------------------------------------------------------------
// Fail-closed verification (exported for callers/tests)
// ---------------------------------------------------------------------------

/**
 * Verify an archive without writing anything: manifest parse + schema, size
 * and SHA-256 of every archived file, SQLite `integrity_check`, audit-chain
 * replay and manifest head-hash/count comparison.
 */
export async function verifyBackup(backupDir: string): Promise<VerifyBackupResult> {
  const root = resolve(backupDir);
  const manifest = readBackupManifest(root);
  const issues: string[] = [];
  let checksumsOk = true;
  const seen = new Set<string>();
  for (const entry of manifest.files) {
    const parts = safeRelativeParts(entry.path);
    if (!parts) {
      issues.push(`${entry.path}: unsafe path in manifest`);
      checksumsOk = false;
      continue;
    }
    const key = parts.join(sep);
    if (seen.has(key)) {
      issues.push(`${entry.path}: duplicated in manifest`);
      checksumsOk = false;
      continue;
    }
    seen.add(key);
    const full = join(root, ...parts);
    if (!existsSync(full)) {
      issues.push(`${entry.path}: missing from archive`);
      checksumsOk = false;
      continue;
    }
    const stat = statSync(full);
    if (!stat.isFile()) {
      issues.push(`${entry.path}: not a regular file`);
      checksumsOk = false;
      continue;
    }
    if (stat.size !== entry.bytes) {
      issues.push(`${entry.path}: size ${stat.size} != manifest ${entry.bytes}`);
      checksumsOk = false;
      continue;
    }
    const digest = await sha256File(full);
    if (digest !== entry.sha256) {
      issues.push(`${entry.path}: sha256 ${digest} != manifest ${entry.sha256}`);
      checksumsOk = false;
    }
  }
  const dbEntry = manifest.files.find((entry) => entry.path === manifest.databaseFile);
  if (!dbEntry) {
    issues.push(`archive does not contain its declared database ${manifest.databaseFile}`);
    checksumsOk = false;
  }
  const dbParts = safeRelativeParts(manifest.databaseFile);
  const dbPath = dbParts ? join(root, ...dbParts) : undefined;
  let dbBytes = dbEntry?.bytes ?? 0;
  if (dbBytes === 0 && dbPath && existsSync(dbPath)) {
    dbBytes = statSync(dbPath).size;
  }

  let auditValid = false;
  let integrityOk = false;
  if (checksumsOk && dbPath) {
    let engine: CortexEngine | undefined;
    try {
      engine = new CortexEngine({ dbPath });
      const integrityRows = engine.db
        .prepare("PRAGMA integrity_check")
        .all<{ integrity_check?: string }>();
      const integrityValues = integrityRows.map((row) => row.integrity_check ?? "");
      integrityOk = integrityValues.length === 1 && integrityValues[0] === "ok";
      if (!integrityOk) {
        issues.push(`sqlite integrity_check failed: ${integrityValues.join("; ")}`);
      }

      const chain = engine.verifyAuditChain();
      const snapshot = readSnapshot(engine.db);
      const auditIssues: string[] = [];
      if (!chain.ok) {
        auditIssues.push(`audit chain invalid: ${chain.failures.join("; ")}`);
      }
      if (chain.headHash !== manifest.auditHeadHash) {
        auditIssues.push(
          `audit head ${chain.headHash} != manifest ${manifest.auditHeadHash}`,
        );
      }
      for (const key of Object.keys(snapshot.counts) as Array<keyof BackupCounts>) {
        if (snapshot.counts[key] !== manifest.counts[key]) {
          auditIssues.push(
            `count ${key}: database ${snapshot.counts[key]} != manifest ${manifest.counts[key]}`,
          );
        }
      }
      if (auditIssues.length > 0) {
        issues.push(...auditIssues);
      } else {
        auditValid = integrityOk;
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      issues.push(`audit verification failed: ${reason}`);
      auditValid = false;
      integrityOk = false;
    } finally {
      try {
        engine?.close();
      } catch {
        /* already closed */
      }
    }
  }

  return {
    backupDir: root,
    manifest,
    checksumsOk,
    auditValid,
    integrityOk,
    issues,
    dbBytes,
    filesChecked: manifest.files.length,
    manifestDigest: manifestDigest(manifest),
  };
}

// ---------------------------------------------------------------------------
// cortex backup
// ---------------------------------------------------------------------------

/**
 * `cortex backup --dir <dataDir> --out <backupDir> [--force] [--verify] [--json]`
 *
 * The source engine may keep writing: `ops/recovery`'s `createBackup()` takes
 * a hot `VACUUM INTO` snapshot, checksums every archived file and records the
 * audit head hash + counts. This wrapper times the backup, verifies the
 * archive (checksums + audit chain) and reports structured metrics.
 */
export async function commandBackup(
  argv: string[],
  io?: BackupCliIo,
): Promise<BackupCommandOutcome> {
  const parsed = parseBackupArgv(argv, "backup");
  const wantsJson = parsed.booleans.has("json");
  if (parsed.booleans.has("help")) {
    const outcome: BackupCommandOutcome = {
      data: { command: "backup", success: true, help: true },
      text: BACKUP_USAGE,
      exitCode: 0,
    };
    emitToIo(io, outcome, wantsJson);
    return outcome;
  }
  if (parsed.values.has("from") || parsed.values.has("target")) {
    throw new UsageError("backup accepts --dir and --out (use restore for --from/--target)");
  }
  const env = io?.env ?? process.env;
  const dataDir = resolveDataDir(parsed.values.get("dir"), env);
  const rawOut = parsed.values.get("out") ?? parsed.positionals[0];
  if (!rawOut || rawOut.trim().length === 0) {
    throw new UsageError("backup requires --out <backupDir>");
  }
  const outDir = resolve(rawOut);
  const force = parsed.booleans.has("force");

  const startedAt = performance.now();
  const result = await createBackup(dataDir, outDir, { force });
  const elapsedMs = Math.max(0, performance.now() - startedAt);
  const verified = await verifyBackup(outDir);
  const dbBytes = verified.dbBytes;
  const speed = throughputMbPerSec(dbBytes, elapsedMs);

  const data: Record<string, unknown> = {
    command: "backup",
    success: true,
    dataDir: resolve(dataDir),
    backupDir: result.backupDir,
    manifestPath: result.manifestPath,
    schema: result.manifest.schema,
    createdAt: result.manifest.createdAt,
    sqliteVersion: result.manifest.sqliteVersion,
    elapsedMs: round(elapsedMs),
    dbBytes,
    throughputMbPerSec: speed,
    auditValid: verified.auditValid,
    checksumsOk: verified.checksumsOk,
    integrityOk: verified.integrityOk,
    auditHeadHash: result.manifest.auditHeadHash,
    counts: result.manifest.counts,
    filesVerified: verified.filesChecked,
    manifestDigest: manifestDigest(result.manifest),
  };

  if (!verified.checksumsOk || !verified.auditValid) {
    throw new BackupError(
      "backup.verify_failed",
      `backup verification failed: ${verified.issues.join("; ") || "unknown failure"}`,
    );
  }

  const humanText =
    `Backed up ${resolve(dataDir)} to ${result.backupDir}: ` +
    `${verified.filesChecked} files, ${dbBytes} bytes, ${round(elapsedMs)} ms ` +
    `(${speed} MB/s), checksums ok, audit chain ok ` +
    `(evidence=${result.manifest.counts.evidence}, beliefs=${result.manifest.counts.beliefs}, ` +
    `audit entries=${result.manifest.counts.auditEntries})`;
  const text = wantsJson ? JSON.stringify(data) : humanText;

  const outcome: BackupCommandOutcome = { data, text, exitCode: 0 };
  emitToIo(io, outcome, wantsJson);
  return outcome;
}

// ---------------------------------------------------------------------------
// cortex restore
// ---------------------------------------------------------------------------

/**
 * `cortex restore --from <backupDir> --target <restoreDir> [--force] [--verify] [--json]`
 *
 * Fail-closed sequence: the full archive checksum verification + audit-chain
 * replay against the manifest run *before* `--target` is touched. Only then
 * does `ops/recovery`'s `restoreBackup()` publish files atomically, reopen the
 * database and re-run `rebuildFromEvidence()`.
 */
export async function commandRestore(
  argv: string[],
  io?: BackupCliIo,
): Promise<BackupCommandOutcome> {
  const parsed = parseBackupArgv(argv, "restore");
  const wantsJson = parsed.booleans.has("json");
  if (parsed.booleans.has("help")) {
    const outcome: BackupCommandOutcome = {
      data: { command: "restore", success: true, help: true },
      text: RESTORE_USAGE,
      exitCode: 0,
    };
    emitToIo(io, outcome, wantsJson);
    return outcome;
  }
  if (parsed.values.has("dir") || parsed.values.has("out")) {
    throw new UsageError("restore accepts --from and --target (use backup for --dir/--out)");
  }
  const rawFrom = parsed.values.get("from") ?? parsed.positionals[0];
  const rawTarget = parsed.values.get("target") ?? parsed.positionals[1];
  if (!rawFrom || rawFrom.trim().length === 0) {
    throw new UsageError("restore requires --from <backupDir>");
  }
  if (!rawTarget || rawTarget.trim().length === 0) {
    throw new UsageError("restore requires --target <restoreDir>");
  }
  const fromDir = resolve(rawFrom);
  const targetDir = resolve(rawTarget);
  const force = parsed.booleans.has("force");

  // Fail closed: checksum + audit chain match the manifest BEFORE any target write.
  const precheck = await verifyBackup(fromDir);
  if (!precheck.checksumsOk) {
    throw new RestoreError(
      "restore.checksum_failed",
      `backup verification failed before restore: ${
        precheck.issues.join("; ") || "checksum mismatch"
      }`,
    );
  }
  if (!precheck.auditValid) {
    throw new RestoreError(
      "restore.audit_invalid",
      `backup audit verification failed before restore: ${
        precheck.issues.join("; ") || "audit chain or manifest mismatch"
      }`,
    );
  }

  const startedAt = performance.now();
  const restored = await restoreBackup(fromDir, targetDir, {
    force,
    ...(parsed.booleans.has("historical") ? { mode: "historical" as const } : {}),
  });
  const elapsedMs = Math.max(0, performance.now() - startedAt);
  const dbBytes = precheck.dbBytes;
  const speed = throughputMbPerSec(dbBytes, elapsedMs);
  const chain = restored.verification.verifyAuditChain;
  const postRebuild = restored.verification.postRebuild;
  const auditValid =
    chain.ok &&
    chain.headHash === restored.manifest.auditHeadHash &&
    (postRebuild === undefined || postRebuild.ok);

  const data: Record<string, unknown> = {
    command: "restore",
    success: true,
    from: fromDir,
    targetDir: restored.targetDir,
    serving: restored.serving,
    elapsedMs: round(elapsedMs),
    dbBytes,
    throughputMbPerSec: speed,
    auditValid,
    checksumsOk: true,
    auditHeadHash: restored.manifest.auditHeadHash,
    counts: restored.verification.counts,
    filesRestored: restored.manifest.files.length,
    manifestDigest: manifestDigest(restored.manifest),
    verifyAuditChain: {
      ok: chain.ok,
      auditEntries: chain.auditEntries,
      evidenceChecked: chain.evidenceChecked,
      beliefChecked: chain.beliefChecked,
      tombstoneChecked: chain.tombstoneChecked,
      headHash: chain.headHash,
    },
    postRebuildOk: postRebuild ? postRebuild.ok : null,
    rebuilt: restored.verification.rebuild
      ? {
          scopeId: restored.verification.rebuild.scopeId,
          evidenceIndexed: restored.verification.rebuild.evidenceIndexed,
          beliefsIndexed: restored.verification.rebuild.beliefsIndexed,
          tombstoneBlocked: restored.verification.rebuild.tombstoneBlocked,
          vectorsIndexed: restored.verification.rebuild.vectorsIndexed,
        }
      : null,
  };

  const humanText =
    `Restored ${restored.manifest.schema} archive from ${fromDir} to ${restored.targetDir}: ` +
    `${restored.manifest.files.length} files, ${dbBytes} bytes, ${round(elapsedMs)} ms ` +
    `(${speed} MB/s), audit chain ok=${chain.ok}, checksums ok, ` +
    `evidence=${restored.verification.counts.evidence}, beliefs=${restored.verification.counts.beliefs}, ` +
    `tombstones=${restored.verification.counts.tombstones}`;
  const text = wantsJson ? JSON.stringify(data) : humanText;

  const outcome: BackupCommandOutcome = { data, text, exitCode: 0 };
  emitToIo(io, outcome, wantsJson);
  return outcome;
}
