/**
 * Spec 27 §97 — restore parity for durable learning tables, rebuildable
 * derived caches, and tombstone reconciliation.
 *
 * Durable learning tables must match before and after a restore. Tables named
 * in `disposableTables` are derived projections: their counts may differ (or
 * disappear) because they rebuild from retained, authorized evidence. Any ID
 * that is both a later tombstone and active after restore proves that an
 * older backup resurrected a deletion, so the restore is rejected. Missing
 * counts are unknown, never zero.
 */

import type { DatabaseHandle } from "@mocaos/cortex-core";

export const LEARNING_PARITY_TABLES = [
  "work_orders",
  "learning_events",
  "learning_questions",
  "learning_selectors",
  "learning_sections",
  "p65_living_pages",
  "p81_procedure_outcomes",
  "p81_procedure_retirements",
] as const;

export interface DerivedRestoreParityOptions {
  /** Derived cache/projection tables whose counts may change across rebuild. */
  disposableTables?: readonly string[];
  /** Tombstone ids recorded after the backup snapshot was taken. */
  laterTombstoneIds?: readonly string[];
  /** Record ids active in the restored snapshot. */
  restoredActiveIds?: readonly string[];
}

export interface DerivedRestoreParityResult {
  ok: boolean;
  mismatches: string[];
  resurrectedTombstones: string[];
}

function isValidCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function describeCount(value: unknown): string {
  if (isValidCount(value)) return String(value);
  if (value === undefined) return "missing";
  return `invalid(${String(value)})`;
}

/**
 * Verify durable parity after restoring a snapshot and reject tombstone
 * resurrection. Disposable tables are exempt from count equality; all other
 * tables present in either count record must agree.
 */
export function verifyDerivedRestoreParity(
  beforeCounts: Readonly<Record<string, number>>,
  afterCounts: Readonly<Record<string, number>>,
  options: DerivedRestoreParityOptions = {},
): DerivedRestoreParityResult {
  const disposable = new Set(options.disposableTables ?? []);
  const tables = new Set<string>(LEARNING_PARITY_TABLES);
  for (const table of Object.keys(beforeCounts)) tables.add(table);
  for (const table of Object.keys(afterCounts)) tables.add(table);

  const mismatches: string[] = [];
  for (const table of [...tables].sort()) {
    if (disposable.has(table)) continue;
    const before = beforeCounts[table];
    const after = afterCounts[table];
    if (before === after && (before === undefined || isValidCount(before))) continue;
    mismatches.push(
      `${table}: before ${describeCount(before)} != after ${describeCount(after)}`,
    );
  }

  const activeIds = new Set(
    (options.restoredActiveIds ?? []).filter(
      (id): id is string => typeof id === "string" && id.length > 0,
    ),
  );
  const laterTombstones = [
    ...new Set(
      (options.laterTombstoneIds ?? []).filter(
        (id): id is string => typeof id === "string" && id.length > 0,
      ),
    ),
  ].sort();
  const activeTombstones = laterTombstones.filter((id) => activeIds.has(id));
  // A later tombstone that is active after restore is a resurrection: the
  // exact sorted intersection of later tombstone ids and restored active ids.
  const resurrectedTombstones = activeTombstones;

  return {
    ok: mismatches.length === 0 && resurrectedTombstones.length === 0,
    mismatches,
    resurrectedTombstones,
  };
}

/**
 * Read-only counts for the durable learning parity inventory. Missing or
 * unreadable tables stay absent (unknown), never coerced to zero; no DDL.
 */
export function readLearningParityCounts(db: DatabaseHandle): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const table of LEARNING_PARITY_TABLES) {
    try {
      const present = db
        .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get<{ present: number | bigint }>(table);
      if (!present) continue;
      const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get<{ n: number | bigint }>();
      const count = Number(row?.n ?? Number.NaN);
      if (Number.isFinite(count) && count >= 0) counts[table] = count;
    } catch {
      /* absent/unreadable table remains unknown */
    }
  }
  return counts;
}
