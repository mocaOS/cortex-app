/**
 * Out-of-band leak surfaces.
 *
 * The trace covers everything that travels over `/mcp` or through the agent.
 * These are the bytes the recorder never sees: every SQLite text/BLOB column,
 * the SQLite file (and WAL/SHM) itself, and the text files the daemon leaves in
 * its data directory — including the clone worktree's `.git/config` and
 * `FETCH_HEAD`, which is exactly where a credential-stuffed remote URL would
 * survive.
 */

import { Database } from "bun:sqlite";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import type { LeakSurface } from "./secrets.ts";

const TEXT_EXTENSIONS = [".json", ".jsonl", ".ndjson", ".log", ".txt", ".md", ".yaml", ".yml", ".csv"];
const GIT_TEXT_FILES = ["config", "FETCH_HEAD"];
const MAX_FILE_BYTES = 4 * 1024 * 1024;

function quoteIdentifier(name: string): string {
  return `"${name.replace(/"/gu, '""')}"`;
}

/** Every text and BLOB column of every table, plus the raw database bytes. */
export function sqliteSurfaces(dbPath: string): LeakSurface[] {
  const surfaces: LeakSurface[] = [];
  if (!existsSync(dbPath)) return surfaces;
  const db = new Database(dbPath, { readonly: true });
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>;
    for (const table of tables) {
      const identifier = quoteIdentifier(table.name);
      const columns = db.prepare(`PRAGMA table_info(${identifier})`).all() as Array<{
        name: string;
      }>;
      const rows = db.prepare(`SELECT * FROM ${identifier}`).all() as Array<Record<string, unknown>>;
      for (const [index, row] of rows.entries()) {
        const rowId = String(index);
        for (const column of columns) {
          const value = row[column.name];
          if (typeof value === "string" && value.length > 0) {
            surfaces.push({
              label: `sqlite:${table.name}.${column.name}#${rowId}`,
              text: value,
            });
          } else if (value instanceof Uint8Array && value.byteLength > 0) {
            surfaces.push({
              label: `sqlite:${table.name}.${column.name}#${rowId}:blob`,
              text: Buffer.from(value).toString("latin1"),
            });
          }
        }
      }
    }
  } finally {
    db.close();
  }
  for (const suffix of ["", "-wal", "-shm"]) {
    const path = `${dbPath}${suffix}`;
    if (!existsSync(path)) continue;
    try {
      surfaces.push({
        label: `sqlite-file:${path.slice(path.lastIndexOf("/") + 1)}`,
        text: Buffer.from(readFileSync(path)).toString("latin1"),
      });
    } catch {
      /* unreadable WAL is not a leak surface we can prove; skip */
    }
  }
  return surfaces;
}

function walkFiles(root: string, into: string[] = []): string[] {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return into;
  }
  for (const entry of entries) {
    const absolute = join(root, entry.name);
    if (entry.isDirectory()) {
      walkFiles(absolute, into);
      continue;
    }
    if (!entry.isFile()) continue;
    const name = entry.name;
    const isGitText =
      absolute.includes("/.git/") && GIT_TEXT_FILES.includes(name);
    const hasTextExtension = TEXT_EXTENSIONS.some((extension) => name.toLowerCase().endsWith(extension));
    if (!isGitText && !hasTextExtension) continue;
    try {
      const stat = statSync(absolute);
      if (stat.size === 0 || stat.size > MAX_FILE_BYTES) continue;
      into.push(absolute);
    } catch {
      /* vanished mid-walk */
    }
  }
  return into;
}

/** Text files under the daemon data directory (clone metadata, job logs). */
export function fileSurfaces(dataDir: string): LeakSurface[] {
  const surfaces: LeakSurface[] = [];
  for (const path of walkFiles(dataDir)) {
    try {
      surfaces.push({
        label: `file:${path.slice(dataDir.length).replace(/^\/+/u, "")}`,
        text: readFileSync(path, "utf8"),
      });
    } catch {
      /* unreadable file: skipped, never guessed */
    }
  }
  return surfaces;
}

/** Every surface the C12 scanner audits outside the trace. */
export function collectSurfaces(options: {
  dbPath: string;
  dataDir: string;
}): LeakSurface[] {
  return [...sqliteSurfaces(options.dbPath), ...fileSurfaces(options.dataDir)];
}
