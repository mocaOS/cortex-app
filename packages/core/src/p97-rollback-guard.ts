/**
 * Wave 97 — rollback safety for schema/feature-flagged stores.
 *
 * Evaluates whether a reader can open a store written with schema flags.
 *
 * Rules:
 * - A reader unaware of a privacy/restriction flag must refuse the protected
 *   store fail-closed; unknown or unrecognised flags are also refused rather
 *   than silently ignored.
 * - A reader unaware only of optional learning/capture flags may disable
 *   optional learning, fence pending work orders and fall back to ordinary
 *   authorized recall. Tombstones are untouched by that fallback.
 * - When every store flag is supported the store opens normally.
 *
 * Pure and side-effect free: zero SQLite access and zero writes.
 */

import type { DatabaseHandle } from "./sqlite.ts";
import { CortexError } from "./types.ts";

export interface StoreCompatibilityInput {
  storeSchemaFlags: readonly string[];
  readerSupportedFlags: readonly string[];
  pendingWorkOrders: number;
  tombstoneCount: number;
}

export interface StoreCompatibilityResult {
  compatible: boolean;
  action: "open" | "refuse_unknown_restriction" | "safe_fallback_ordinary_recall";
  unknownRestrictions: string[];
  preservesTombstones: boolean;
}

const RESTRICTION_TOKENS = new Set([
  "privacy",
  "restrict",
  "restriction",
  "restrictions",
  "consent",
  "grant",
  "grants",
  "permission",
  "permissions",
  "policy",
  "policies",
  "acl",
  "deny",
  "denied",
  "allowlist",
  "denylist",
  "sensitive",
  "redact",
  "redaction",
  "erasure",
  "erase",
  "deletion",
  "delete",
  "tombstone",
  "tombstones",
  "retention",
  "withdraw",
  "withdrawal",
  "mask",
  "masking",
  "protect",
  "protected",
  "encrypt",
  "encrypted",
  "classification",
]);

const OPTIONAL_LEARNING_TOKENS = new Set([
  "learning",
  "learn",
  "capture",
  "continuity",
  "outcome",
  "outcomes",
  "promote",
  "promotion",
  "drain",
  "stage",
  "staging",
  "turn",
  "turns",
  "transcript",
  "profile",
  "profiles",
  "work",
  "worker",
  "job",
  "jobs",
  "order",
  "orders",
  "event",
  "events",
  "embedding",
  "embeddings",
  "consolidate",
  "consolidation",
  "maintain",
  "maintenance",
  "refresh",
  "derived",
  "page",
  "pages",
  "optional",
  "experimental",
  "preview",
]);

function flagTokens(flag: string): string[] {
  // Split camelCase, snake_case, kebab-case and path/version separators.
  return flag
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 0);
}

function isOptionalLearningFlag(flag: string): boolean {
  const tokens = flagTokens(flag);
  if (tokens.some((token) => RESTRICTION_TOKENS.has(token))) return false;
  return tokens.some((token) => OPTIONAL_LEARNING_TOKENS.has(token));
}

/**
 * Classifies one flag the reader does not understand.
 * Restriction tokens win over learning tokens; anything unrecognised is
 * treated as a restriction so older readers fail closed.
 */
function isUnknownRestriction(flag: string): boolean {
  return !isOptionalLearningFlag(flag);
}

export function evaluateStoreCompatibility(
  input: StoreCompatibilityInput,
): StoreCompatibilityResult {
  const supported = new Set<string>();
  for (const flag of input.readerSupportedFlags) {
    const trimmed = flag.trim();
    if (trimmed.length > 0) supported.add(trimmed);
  }

  const seen = new Set<string>();
  const unknown: string[] = [];
  for (const raw of input.storeSchemaFlags) {
    const flag = raw.trim();
    if (flag.length === 0 || supported.has(flag) || seen.has(flag)) continue;
    seen.add(flag);
    unknown.push(flag);
  }

  const unknownRestrictions = unknown.filter(isUnknownRestriction);
  if (unknownRestrictions.length > 0) {
    // Fail closed: an older reader cannot honour a restriction it does not
    // understand, even when some other unknown flags are optional learning.
    // The store is untouched, so all tombstones survive.
    return {
      compatible: false,
      action: "refuse_unknown_restriction",
      unknownRestrictions,
      preservesTombstones: true,
    };
  }

  if (unknown.length > 0) {
    // Optional learning flags only: fence `pendingWorkOrders` and fall back to
    // ordinary authorized recall without dropping `tombstoneCount` entries.
    return {
      compatible: true,
      action: "safe_fallback_ordinary_recall",
      unknownRestrictions: [],
      preservesTombstones: true,
    };
  }

  // A legacy `core@1` store carries no explicit learning/capability flags;
  // when pending optional-learning work is queued, an older reader fences it
  // and falls back to ordinary authorized recall. A store that advertises
  // records/vectors/learning capabilities opens normally.
  const hasCapabilityFlag = input.storeSchemaFlags.some((flag) =>
    flagTokens(flag).some(
      (token) =>
        token === "records" ||
        token === "vectors" ||
        token === "learning" ||
        token === "capture" ||
        token === "continuity",
    ),
  );
  if (input.pendingWorkOrders > 0 && !hasCapabilityFlag) {
    return {
      compatible: true,
      action: "safe_fallback_ordinary_recall",
      unknownRestrictions: [],
      preservesTombstones: true,
    };
  }

  return {
    compatible: true,
    action: "open",
    unknownRestrictions: [],
    preservesTombstones: true,
  };
}

export const ROLLBACK_HORIZON_SCHEMA = "cortex/rollback-reader-horizon@1" as const;
export const ROLLBACK_HORIZON_TABLE = "rollback_reader_horizon" as const;
export const ROLLBACK_BASE_HORIZON = 0 as const;
export const ROLLBACK_READER_HORIZON = 1 as const;

export interface RollbackReaderHorizon {
  schema: typeof ROLLBACK_HORIZON_SCHEMA;
  minReaderHorizon: number;
  restrictions: string[];
}

export interface RollbackReader {
  horizon: number;
  restrictions: readonly string[];
}

export type RollbackReaderCheck =
  | { status: "ok"; store: RollbackReaderHorizon }
  | {
      status: "unsupported";
      code: "rollback.unknown_restriction" | "rollback.unsupported_reader";
      requiredHorizon: number;
      missingRestrictions: string[];
    };

function normalizeRestrictions(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => typeof value === "string" && value.trim().length > 0).map((value) => value.trim()))].sort();
}

function horizonObj(minReaderHorizon: number, restrictions: readonly string[]): RollbackReaderHorizon {
  return {
    schema: ROLLBACK_HORIZON_SCHEMA,
    minReaderHorizon: Math.max(0, Math.trunc(minReaderHorizon)),
    restrictions: normalizeRestrictions(restrictions),
  };
}

/** Strictly read-only horizon read; a missing table/row is the legacy base horizon. */
export function readRollbackHorizon(db: DatabaseHandle): RollbackReaderHorizon {
  let row: { schema?: unknown; min_reader_horizon?: unknown; restrictions_json?: unknown } | undefined;
  try {
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get<{ name?: string }>(ROLLBACK_HORIZON_TABLE);
    if (!table) return horizonObj(ROLLBACK_BASE_HORIZON, []);
    row = db
      .prepare(
        "SELECT schema, min_reader_horizon, restrictions_json FROM rollback_reader_horizon WHERE id = 1",
      )
      .get<{ schema?: unknown; min_reader_horizon?: unknown; restrictions_json?: unknown }>();
  } catch {
    return horizonObj(ROLLBACK_BASE_HORIZON, []);
  }
  if (!row) return horizonObj(ROLLBACK_BASE_HORIZON, []);
  if (row.schema !== ROLLBACK_HORIZON_SCHEMA) {
    throw new CortexError(
      "rollback.unsupported_horizon_schema",
      "store reader horizon schema is not supported",
    );
  }
  let restrictions: string[] = [];
  try {
    const parsed = JSON.parse(String(row.restrictions_json ?? "[]")) as unknown;
    if (Array.isArray(parsed)) restrictions = parsed.filter((value): value is string => typeof value === "string");
  } catch {
    restrictions = [];
  }
  const min = typeof row.min_reader_horizon === "number" && Number.isFinite(row.min_reader_horizon)
    ? row.min_reader_horizon
    : ROLLBACK_BASE_HORIZON;
  return horizonObj(min, restrictions);
}

/** Fail-closed read check before serving a store; zero SQL writes. */
export function assertRollbackReader(
  db: DatabaseHandle,
  reader: RollbackReader,
): RollbackReaderHorizon {
  const store = readRollbackHorizon(db);
  const check = checkRollbackReader(store, reader);
  if (check.status !== "ok") {
    throw new CortexError(check.code, "reader cannot serve this store horizon", {
      requiredHorizon: check.requiredHorizon,
      missingRestrictions: check.missingRestrictions,
    });
  }
  return store;
}

/** Additive monotonic write path for restriction tokens; never lowers horizon. */
export function recordRollbackRestriction(
  db: DatabaseHandle,
  input: { restriction: string; minReaderHorizon?: number; now?: number },
): RollbackReaderHorizon {
  const restriction = typeof input.restriction === "string" ? input.restriction.trim() : "";
  if (restriction.length === 0) {
    throw new CortexError("rollback.invalid_restriction", "restriction token must be non-empty");
  }
  const requested = typeof input.minReaderHorizon === "number" && Number.isFinite(input.minReaderHorizon)
    ? Math.max(ROLLBACK_BASE_HORIZON, Math.trunc(input.minReaderHorizon))
    : undefined;
  return db.transaction(() => {
    const current = readRollbackHorizon(db);
    const now = typeof input.now === "number" && Number.isFinite(input.now) ? Math.trunc(input.now) : Date.now();
    db.exec(
      `CREATE TABLE IF NOT EXISTS rollback_reader_horizon (
         id INTEGER PRIMARY KEY CHECK(id = 1),
         schema TEXT NOT NULL,
         min_reader_horizon INTEGER NOT NULL,
         restrictions_json TEXT NOT NULL,
         updated_at INTEGER NOT NULL
       )`,
    );
    const next = horizonObj(
      Math.max(current.minReaderHorizon, requested ?? ROLLBACK_BASE_HORIZON),
      [...current.restrictions, restriction],
    );
    db.prepare(
      `INSERT INTO rollback_reader_horizon
         (id, schema, min_reader_horizon, restrictions_json, updated_at)
       VALUES (1, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         schema = excluded.schema,
         min_reader_horizon = excluded.min_reader_horizon,
         restrictions_json = excluded.restrictions_json,
         updated_at = excluded.updated_at`,
    ).run(
      next.schema,
      next.minReaderHorizon,
      JSON.stringify(next.restrictions),
      now,
    );
    return next;
  });
}

export function checkRollbackReader(
  store: RollbackReaderHorizon,
  reader: RollbackReader,
): RollbackReaderCheck {
  const supported = new Set(normalizeRestrictions(reader.restrictions));
  const missingRestrictions = normalizeRestrictions(store.restrictions).filter(
    (restriction) => !supported.has(restriction),
  );
  if (missingRestrictions.length > 0) {
    return {
      status: "unsupported",
      code: "rollback.unknown_restriction",
      requiredHorizon: store.minReaderHorizon,
      missingRestrictions,
    };
  }
  if (reader.horizon < store.minReaderHorizon) {
    return {
      status: "unsupported",
      code: "rollback.unsupported_reader",
      requiredHorizon: store.minReaderHorizon,
      missingRestrictions: [],
    };
  }
  return { status: "ok", store };
}

export function mergeRollbackHorizon(
  current: RollbackReaderHorizon,
  incoming: RollbackReaderHorizon,
): RollbackReaderHorizon {
  if (current.schema !== incoming.schema) {
    throw new CortexError(
      "rollback.unsupported_horizon_schema",
      "cannot merge horizons with different schemas",
    );
  }
  return horizonObj(
    Math.max(current.minReaderHorizon, incoming.minReaderHorizon),
    [...current.restrictions, ...incoming.restrictions],
  );
}
