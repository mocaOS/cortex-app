/**
 * Scoped API keys for the Cortex brain API.
 *
 * A key is shown exactly once, at creation. Only its SHA-256 hash lives in
 * SQLite (`api_keys.key_hash`), so a database leak never yields a usable
 * credential. Every operation returns an `ApiKeyRecord` that never carries the
 * hash or the raw secret.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";

import { sha256Hex } from "./crypto.ts";
import type { DatabaseHandle } from "./sqlite.ts";

export type ApiKeyRole = "read" | "ingest" | "write" | "admin";

export const API_KEY_ROLES: readonly ApiKeyRole[] = ["read", "ingest", "write", "admin"] as const;

export const API_KEY_PREFIXES: Record<ApiKeyRole, string> = {
  read: "cortex_ro_",
  ingest: "cortex_in_",
  write: "cortex_rw_",
  admin: "cortex_ad_",
};

export interface ApiKeyRecord {
  id: string;
  name: string;
  keyPrefix: string;
  role: ApiKeyRole;
  scopes: string[];
  principalId: string;
  isActive: boolean;
  requestCount: number;
  lastUsedAt?: number;
  createdAt: number;
  revokedAt?: number;
}

export interface CreateApiKeyInput {
  name: string;
  role: ApiKeyRole;
  scopes?: string[];
  principalId?: string;
}

export interface CreateApiKeyResult {
  key: string;
  record: ApiKeyRecord;
}

export interface UpdateApiKeyInput {
  name?: string;
  role?: ApiKeyRole;
  scopes?: string[];
  isActive?: boolean;
}

export type ApiKeyVerifyResult =
  | { ok: true; record: ApiKeyRecord }
  | { ok: false; reason: "missing" | "invalid" | "inactive" | "revoked" };

interface ApiKeyRow {
  id: string;
  name: string;
  key_prefix: string;
  key_hash: string;
  role: string;
  scopes_json: string;
  principal_id: string;
  is_active: number;
  request_count: number;
  last_used_at: number | null;
  created_at: number;
  revoked_at: number | null;
}

const ROLE_RANK: Record<ApiKeyRole, number> = { read: 0, ingest: 1, write: 2, admin: 3 };

const MAX_NAME_LENGTH = 120;

function assertRole(role: string): asserts role is ApiKeyRole {
  if (!API_KEY_ROLES.includes(role as ApiKeyRole)) {
    throw new Error(`api key: unknown role ${JSON.stringify(role)}`);
  }
}

function normalizeName(name: string): string {
  const trimmed = typeof name === "string" ? name.trim() : "";
  if (trimmed.length < 1 || trimmed.length > MAX_NAME_LENGTH) {
    throw new Error(`api key: name must be 1..${MAX_NAME_LENGTH} characters`);
  }
  return trimmed;
}

function normalizeScopes(scopes: readonly string[] | undefined): string[] {
  if (!scopes) return ["*"];
  const out: string[] = [];
  for (const scope of scopes) {
    if (typeof scope !== "string") continue;
    const trimmed = scope.trim();
    if (trimmed.length === 0) continue;
    if (!out.includes(trimmed)) out.push(trimmed);
  }
  return out.length > 0 ? out : ["*"];
}

function parseScopes(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((scope): scope is string => typeof scope === "string");
  } catch {
    return [];
  }
}

function recordFromRow(row: ApiKeyRow): ApiKeyRecord {
  const record: ApiKeyRecord = {
    id: row.id,
    name: row.name,
    keyPrefix: row.key_prefix,
    role: row.role as ApiKeyRole,
    scopes: parseScopes(row.scopes_json),
    principalId: row.principal_id,
    isActive: row.is_active === 1,
    requestCount: row.request_count,
    createdAt: row.created_at,
  };
  if (row.last_used_at !== null) record.lastUsedAt = row.last_used_at;
  if (row.revoked_at !== null) record.revokedAt = row.revoked_at;
  return record;
}

function hashesEqual(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex, "hex");
  const b = Buffer.from(bHex, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** `admin > write > ingest > read`. */
export function roleSatisfies(actual: ApiKeyRole, required: ApiKeyRole): boolean {
  return ROLE_RANK[actual] >= ROLE_RANK[required];
}

export function keyAllowsScope(
  record: Pick<ApiKeyRecord, "scopes">,
  scopeId?: string,
): boolean {
  if (!scopeId) return true;
  return record.scopes.includes("*") || record.scopes.includes(scopeId);
}

export function authorizeApiKey(
  record: ApiKeyRecord,
  requiredRole: ApiKeyRole,
  scopeId?: string,
): { allowed: true } | { allowed: false; code: "insufficient_role" | "scope_forbidden"; message: string } {
  if (!roleSatisfies(record.role, requiredRole)) {
    return {
      allowed: false,
      code: "insufficient_role",
      message: `role ${record.role} cannot satisfy ${requiredRole}`,
    };
  }
  if (!keyAllowsScope(record, scopeId)) {
    return {
      allowed: false,
      code: "scope_forbidden",
      message: `key scopes do not include ${scopeId}`,
    };
  }
  return { allowed: true };
}

export class ApiKeyStore {
  constructor(
    private readonly db: DatabaseHandle,
    private readonly nowFn: () => number = () => Date.now(),
  ) {}

  create(input: CreateApiKeyInput): CreateApiKeyResult {
    const name = normalizeName(input.name);
    assertRole(input.role);
    const role = input.role;
    const scopes = normalizeScopes(input.scopes);
    const suffix = randomBytes(8).toString("hex");
    const id = `key_${suffix}`;
    const principalId =
      typeof input.principalId === "string" && input.principalId.trim().length > 0
        ? input.principalId.trim()
        : `agent:key_${suffix}`;
    const rawKey = `${API_KEY_PREFIXES[role]}${randomBytes(24).toString("hex")}`;
    const keyHash = sha256Hex(rawKey);
    const keyPrefix = `${rawKey.slice(0, 18)}...`;
    const now = this.nowFn();

    this.db
      .prepare(
        `INSERT INTO api_keys
          (id, name, key_prefix, key_hash, role, scopes_json, principal_id,
           is_active, request_count, last_used_at, created_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, NULL, ?, NULL)`,
      )
      .run(id, name, keyPrefix, keyHash, role, JSON.stringify(scopes), principalId, now);

    return {
      key: rawKey,
      record: {
        id,
        name,
        keyPrefix,
        role,
        scopes: [...scopes],
        principalId,
        isActive: true,
        requestCount: 0,
        createdAt: now,
      },
    };
  }

  list(options: { includeRevoked?: boolean } = {}): ApiKeyRecord[] {
    const sql = options.includeRevoked
      ? `SELECT * FROM api_keys ORDER BY created_at DESC, rowid DESC`
      : `SELECT * FROM api_keys WHERE revoked_at IS NULL ORDER BY created_at DESC, rowid DESC`;
    return this.db.prepare(sql).all<ApiKeyRow>().map(recordFromRow);
  }

  get(id: string): ApiKeyRecord | undefined {
    const row = this.db.prepare(`SELECT * FROM api_keys WHERE id = ?`).get<ApiKeyRow>(id);
    return row ? recordFromRow(row) : undefined;
  }

  update(id: string, patch: UpdateApiKeyInput): ApiKeyRecord | undefined {
    const existing = this.get(id);
    if (!existing || existing.revokedAt !== undefined) return undefined;

    const assignments: string[] = [];
    const values: (string | number)[] = [];

    if (patch.name !== undefined) {
      assignments.push("name = ?");
      values.push(normalizeName(patch.name));
    }
    if (patch.role !== undefined) {
      assertRole(patch.role);
      assignments.push("role = ?");
      values.push(patch.role);
    }
    if (patch.scopes !== undefined) {
      assignments.push("scopes_json = ?");
      values.push(JSON.stringify(normalizeScopes(patch.scopes)));
    }
    if (patch.isActive !== undefined) {
      assignments.push("is_active = ?");
      values.push(patch.isActive ? 1 : 0);
    }

    if (assignments.length === 0) return existing;

    this.db
      .prepare(`UPDATE api_keys SET ${assignments.join(", ")} WHERE id = ?`)
      .run(...values, id);
    return this.get(id);
  }

  revoke(id: string): boolean {
    const existing = this.get(id);
    if (!existing) return false;
    if (existing.revokedAt !== undefined) return true;
    this.db
      .prepare(`UPDATE api_keys SET is_active = 0, revoked_at = ? WHERE id = ? AND revoked_at IS NULL`)
      .run(this.nowFn(), id);
    return true;
  }

  delete(id: string): boolean {
    const result = this.db.prepare(`DELETE FROM api_keys WHERE id = ?`).run(id);
    return Number(result.changes) > 0;
  }

  hasActiveKeys(): boolean {
    const row = this.db
      .prepare(`SELECT 1 AS present FROM api_keys WHERE is_active = 1 AND revoked_at IS NULL LIMIT 1`)
      .get<{ present: number }>();
    // Drivers differ: bun returns `null`, node:sqlite returns `undefined`.
    return row !== undefined && row !== null;
  }

  /**
   * Verify one presented key.
   *
   * `recordUsage` defaults to `true`, so every ordinary API call keeps its
   * historical counter/`last_used_at` behaviour. A pure read-only probe (the
   * daemon's `GET /health`) passes `{ recordUsage: false }` to verify the hash,
   * active flag and revocation state without the `UPDATE api_keys` statement —
   * no row churn, no SQLite WAL write lock, so health polling can never queue
   * behind (or block) a writer.
   */
  verify(rawKey: string | undefined | null, options: { recordUsage?: boolean } = {}): ApiKeyVerifyResult {
    const candidate = typeof rawKey === "string" ? rawKey.trim() : "";
    if (candidate.length === 0) return { ok: false, reason: "missing" };

    const hash = sha256Hex(candidate);
    const row = this.db.prepare(`SELECT * FROM api_keys WHERE key_hash = ?`).get<ApiKeyRow>(hash);

    if (!row || !hashesEqual(row.key_hash, hash)) return { ok: false, reason: "invalid" };
    if (row.revoked_at !== null) return { ok: false, reason: "revoked" };
    if (row.is_active !== 1) return { ok: false, reason: "inactive" };

    let record = recordFromRow(row);
    if (options.recordUsage !== false) {
      const now = this.nowFn();
      this.db
        .prepare(`UPDATE api_keys SET request_count = request_count + 1, last_used_at = ? WHERE id = ?`)
        .run(now, row.id);
      record = { ...record, requestCount: record.requestCount + 1, lastUsedAt: now };
    }
    return { ok: true, record };
  }
}
