/** Atomic temp-file + fsync + rename writes shared by every host installer. */
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

export interface AtomicWriteOptions {
  mode?: number;
  /** Preserve the existing destination file mode when present. */
  preserveExistingMode?: boolean;
  /** Test seam for deterministic failure injection. */
  ops?: {
    writeSync?: (fd: number, data: Buffer) => number;
    fsyncSync?: (fd: number) => void;
    renameSync?: (from: string, to: string) => void;
  };
}

export function atomicWriteFile(
  path: string,
  content: string,
  options: AtomicWriteOptions = {},
): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  let existingMode: number | undefined;
  try {
    existingMode = statSync(path).mode & 0o777;
  } catch {
    existingMode = undefined;
  }
  const mode =
    options.mode ?? (options.preserveExistingMode !== false ? existingMode : undefined);
  const temp = join(
    dir,
    `.${basename(path)}.cortex-tmp-${process.pid}-${randomBytes(6).toString("hex")}`,
  );
  const data = Buffer.from(content, "utf8");
  const ops = options.ops ?? {};
  let fd: number | undefined;
  try {
    fd = openSync(temp, "wx", 0o600);
    const writer = ops.writeSync ?? ((handle: number, buf: Buffer) => writeSync(handle, buf));
    let offset = 0;
    while (offset < data.length) {
      const written = writer(fd, data.subarray(offset));
      if (written <= 0) throw new Error(`short write to ${temp}`);
      offset += written;
    }
    (ops.fsyncSync ?? fsyncSync)(fd);
    closeSync(fd);
    fd = undefined;
    if (mode !== undefined) {
      try {
        chmodSync(temp, mode);
      } catch {
        /* best-effort mode preservation */
      }
    }
    (ops.renameSync ?? renameSync)(temp, path);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* already closed */
      }
    }
    try {
      if (existsSync(temp)) unlinkSync(temp);
    } catch {
      /* best-effort cleanup */
    }
    throw error;
  }
}

/** First backup only: later runs must never overwrite the original bytes. */
export function atomicWriteBackup(backupPath: string, previous: string): void {
  if (existsSync(backupPath)) return;
  atomicWriteFile(backupPath, previous, { mode: 0o600 });
}

/** Atomically remove a file via a same-directory tombstone rename. */
export function atomicRemoveFile(path: string): "remove" | "missing" {
  if (!existsSync(path)) return "missing";
  const dir = dirname(path);
  const tombstone = join(
    dir,
    `.${basename(path)}.cortex-rm-${process.pid}-${randomBytes(4).toString("hex")}`,
  );
  renameSync(path, tombstone);
  try {
    unlinkSync(tombstone);
  } catch {
    /* tombstone disappeared */
  }
  return "remove";
}
