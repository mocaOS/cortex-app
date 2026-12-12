/**
 * `<dataDir>/daemon.json` — the one file that lets a second `cortex` process
 * find the daemon that already owns this store.
 *
 * The CLI opens SQLite directly for every local command. When `cortex serve`
 * is running that same database, two writers can collide (`SQLITE_BUSY`, or a
 * silent second WAL writer). `commandServe` therefore publishes its bound
 * address, PID, database path and principal here — atomically, `0600`, next to
 * the identity — and every write command probes it before touching SQLite.
 *
 * The file is advisory: a missing, unreadable or stale lock is never fatal, it
 * only means "no daemon to proxy to". Cleanup is PID-checked so a restarting
 * daemon can never delete the lock its successor just wrote.
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

/** Everything a client needs to reach (and trust) one running daemon. */
export interface DaemonLock {
  /** `process.pid` of the daemon. */
  pid: number;
  /** Host the daemon bound (as requested: `127.0.0.1`, `0.0.0.0`, `::`, …). */
  host: string;
  /** Actual bound port (`server.address().port`), never the requested `0`. */
  port: number;
  /** Absolute SQLite path the daemon writes. */
  dbPath: string;
  /** Identity principal the daemon signs with. */
  principalId: string;
  /** `cortex --version` of the daemon. */
  version: string;
  /** Epoch milliseconds when the listener came up. */
  startedAt: number;
}

export const DAEMON_LOCK_FILE = "daemon.json";

/** `<dataDir>/daemon.json`. */
export function daemonLockPath(dataDir: string): string {
  return join(dataDir, DAEMON_LOCK_FILE);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function validPort(value: unknown): number | undefined {
  const port = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return undefined;
  return port;
}

/** Coerce one parsed JSON value into a lock, or `undefined` when malformed. */
function coerceDaemonLock(value: unknown): DaemonLock | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const host = nonEmptyString(record["host"]);
  const port = validPort(record["port"]);
  const dbPath = nonEmptyString(record["dbPath"]);
  const principalId = nonEmptyString(record["principalId"]);
  const version = nonEmptyString(record["version"]);
  const pid = typeof record["pid"] === "number" ? record["pid"] : Number(record["pid"]);
  if (!host || port === undefined || !dbPath || !principalId || !version) return undefined;
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  const startedAt =
    typeof record["startedAt"] === "number" && Number.isFinite(record["startedAt"])
      ? record["startedAt"]
      : 0;
  return {
    pid: Math.trunc(pid),
    host,
    port,
    dbPath,
    principalId,
    version,
    startedAt: Math.trunc(startedAt),
  };
}

/**
 * Publish the daemon lock atomically: a unique temp file in the same directory
 * (`0600`) is renamed over `daemon.json`, so a concurrent reader always sees
 * either the previous complete lock or the new one — never a half-written file.
 */
export function writeDaemonLock(dataDir: string, lock: DaemonLock): string {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const path = daemonLockPath(dataDir);
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(lock, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* best effort on exotic filesystems; the create mode already applied */
  }
  renameSync(tmp, path);
  try {
    chmodSync(path, 0o600);
  } catch {
    /* rename preserves the temp file mode; this only tightens an odd umask */
  }
  return path;
}

/**
 * Read the lock tolerantly.
 *
 * A missing file is "no daemon"; JSON that does not parse is stale garbage and
 * is removed (the write is atomic, so a corrupt file cannot belong to a healthy
 * daemon). Valid JSON with an unknown/future shape is *ignored*, never deleted:
 * a newer daemon may write fields this version does not know, and its live lock
 * must survive an older CLI probing it.
 */
export function readDaemonLock(dataDir: string): DaemonLock | undefined {
  const path = daemonLockPath(dataDir);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    removeLockFile(path);
    return undefined;
  }
  return coerceDaemonLock(parsed);
}

function removeLockFile(path: string): boolean {
  try {
    rmSync(path, { force: true });
    return !existsSync(path);
  } catch {
    return false;
  }
}

/**
 * Remove the lock, but only when it still belongs to `expectedPid`.
 *
 * A daemon restart writes a new lock the moment the successor listens; the
 * predecessor's shutdown must not delete that fresh file, so the delete is
 * conditional. Omitting `expectedPid` is an explicit "remove whatever is
 * there" (used by tests and by a stale-PID sweep that already read the PID).
 */
export function clearDaemonLock(dataDir: string, expectedPid?: number): boolean {
  const path = daemonLockPath(dataDir);
  if (expectedPid !== undefined) {
    const current = readDaemonLock(dataDir);
    if (current === undefined || current.pid !== expectedPid) return false;
  } else if (!existsSync(path)) {
    return false;
  }
  return removeLockFile(path);
}

/**
 * `process.kill(pid, 0)` — true for a live (or at least existing) process.
 *
 * `EPERM` means the PID exists but is owned by another user, which is still
 * alive; `ESRCH` is the only dead answer.
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
