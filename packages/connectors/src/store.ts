/**
 * Generic connector source store.
 *
 * One SQLite table serves every connector: plugin-specific fields live in
 * `config_json`, per-plugin credentials live in AES-256-GCM ciphertext, and the
 * sync watermark lives in `cursor_json`. Adding a connector therefore adds
 * zero tables and zero custom persistence code.
 *
 * Secrets never leave this module in plaintext: `ConnectorSourceRecord` carries
 * only `hasSecrets` + `secretKeys`, and `decryptSecretsFor()` is the one
 * explicit call a sync makes. Error messages are scrubbed of every known
 * secret value before they are stored.
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from "node:crypto";

import { CortexError, type DatabaseHandle } from "@mocaos/cortex-core";

import type {
  ConnectorSourceRecord,
  ConnectorStatus,
  ConnectorSyncCursor,
  CreateConnectorSourceInput,
  UpdateConnectorSourceInput,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

/** Idempotent schema; safe to run on every boot and on existing databases. */
export const CONNECTOR_SOURCES_SCHEMA = `
CREATE TABLE IF NOT EXISTS connector_sources (
  id TEXT PRIMARY KEY,
  plugin_id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  name TEXT NOT NULL,
  config_json TEXT NOT NULL,
  secrets_ciphertext TEXT,
  secrets_iv TEXT,
  secrets_tag TEXT,
  secret_keys_json TEXT NOT NULL DEFAULT '[]',
  cursor_json TEXT NOT NULL DEFAULT '{"itemHashes":{}}',
  auto_sync_minutes INTEGER NOT NULL DEFAULT 0,
  last_synced_at INTEGER,
  last_status TEXT NOT NULL DEFAULT 'idle',
  last_error TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  next_sync_due INTEGER,
  document_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_connector_sources_scope
  ON connector_sources(scope_id, created_at);
`;

/** Hard ceiling for scheduled retries: 24 hours. */
export const MAX_CONNECTOR_BACKOFF_MINUTES = 1440;

const KEY_BYTES = 32;
const IV_BYTES = 12;

function invalid(message: string): CortexError {
  return new CortexError("invalid_request", message);
}

/**
 * Config keys that must never carry a plaintext credential.
 *
 * Secrets travel in the encrypted `secrets` payload only, so a form (or API
 * client) that puts a token in `config` is rejected instead of persisting it
 * in `config_json` and echoing it back from `get()` / `list()`.
 */
export const FORBIDDEN_CONFIG_SECRET_KEYS = ["token", "apiKey", "password", "secret"] as const;

const SECRET_KEY_SHAPE = /^(token|apikey|password|secret)$/;

/**
 * Reject credential-shaped keys inside a connector config object.
 *
 * Empty / null values are tolerated (untouched form fields round-trip as empty
 * strings); any real value throws `invalid_request`.
 */
export function assertNoConfigSecrets(config: Record<string, unknown>): void {
  for (const key of Object.keys(config)) {
    const normalized = key.toLowerCase().replace(/[_-]/g, "");
    if (!SECRET_KEY_SHAPE.test(normalized)) continue;
    const value = config[key];
    if (value === undefined || value === null || value === "") continue;
    if (normalized === "token") {
      throw invalid("token must be supplied in secrets, not config");
    }
    throw invalid(`${key} must be supplied in secrets, not config`);
  }
}

interface ConnectorSourceRow {
  id: string;
  plugin_id: string;
  scope_id: string;
  name: string;
  config_json: string;
  secrets_ciphertext: string | null;
  secrets_iv: string | null;
  secrets_tag: string | null;
  secret_keys_json: string;
  cursor_json: string;
  auto_sync_minutes: number;
  last_synced_at: number | null;
  last_status: string;
  last_error: string | null;
  consecutive_failures: number;
  next_sync_due: number | null;
  document_count: number;
  created_at: number;
}

// ---------------------------------------------------------------------------
// AES-256-GCM secrets
// ---------------------------------------------------------------------------

export interface EncryptedConnectorSecrets {
  ciphertext: string;
  iv: string;
  tag: string;
}

/**
 * Normalize an arbitrary master key into 32 bytes.
 *
 * A 32-byte input is used verbatim; anything else is hashed with SHA-256 so
 * callers can pass a passphrase-shaped value without ceremony.
 */
export function normalizeConnectorMasterKey(masterKey: Buffer): Buffer {
  if (!Buffer.isBuffer(masterKey) || masterKey.length === 0) {
    throw invalid("masterKey must be a non-empty Buffer");
  }
  return masterKey.length === KEY_BYTES ? masterKey : createHash("sha256").update(masterKey).digest();
}

/** Encrypt a connector's secrets object (JSON) with AES-256-GCM. */
export function encryptConnectorSecrets(
  secrets: Record<string, string>,
  masterKey: Buffer,
): EncryptedConnectorSecrets {
  const key = normalizeConnectorMasterKey(masterKey);
  const plaintext = JSON.stringify(canonicalSecrets(secrets));
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return {
    ciphertext: ciphertext.toString("base64"),
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
  };
}

/** Decrypt a secrets payload produced by {@link encryptConnectorSecrets}. */
export function decryptConnectorSecrets(
  ciphertext: string,
  iv: string,
  tag: string,
  masterKey: Buffer,
): Record<string, string> {
  const key = normalizeConnectorMasterKey(masterKey);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
    decipher.setAuthTag(Buffer.from(tag, "base64"));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(ciphertext, "base64")),
      decipher.final(),
    ]);
    const parsed = JSON.parse(plain.toString("utf8")) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("secrets payload is not an object");
    }
    const secrets: Record<string, string> = {};
    for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "string") secrets[name] = value;
    }
    return secrets;
  } catch {
    throw new CortexError("invalid_request", "stored connector secrets could not be decrypted");
  }
}

function canonicalSecrets(secrets: Record<string, string>): Record<string, string> {
  if (secrets === null || typeof secrets !== "object" || Array.isArray(secrets)) {
    throw invalid("secrets must be an object of strings");
  }
  const out: Record<string, string> = {};
  for (const key of Object.keys(secrets).sort()) {
    const value = (secrets as Record<string, unknown>)[key];
    if (typeof value !== "string") throw invalid(`secret ${key} must be a string`);
    if (value.length > 0) out[key] = value;
  }
  return out;
}

/**
 * Replace every known secret value in a message with `***`.
 *
 * Connector failures are stored and re-served over HTTP, so an upstream error
 * that echoes the token (or a URL containing it) must never persist verbatim.
 */
export function scrubConnectorSecrets(
  message: string,
  secrets: Record<string, string> | undefined,
): string {
  let out = String(message ?? "");
  const values = Object.values(secrets ?? {})
    .filter((value) => typeof value === "string" && value.length > 0)
    .sort((a, b) => b.length - a.length);
  for (const value of values) out = out.split(value).join("***");
  // `Token <credential>` / `Bearer <credential>` upstream echoes.
  out = out.replace(/\b(token|bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, (_match, scheme: string) => `${scheme} ***`);
  return out;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function validateAutoSyncMinutes(value: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw invalid("autoSyncMinutes must be a non-negative number");
  }
  return Math.round(value);
}

function validateConfig(config: unknown): Record<string, unknown> {
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    throw invalid("config must be an object");
  }
  const record = config as Record<string, unknown>;
  assertNoConfigSecrets(record);
  return record;
}

function parseJsonObject<T>(raw: string | null | undefined, fallback: T): T {
  if (typeof raw !== "string" || raw.length === 0) return fallback;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed !== null && typeof parsed === "object" ? (parsed as T) : fallback;
  } catch {
    return fallback;
  }
}

function normalizedCursor(cursor: ConnectorSyncCursor | undefined): ConnectorSyncCursor {
  const itemHashes: Record<string, string> = {};
  for (const [externalId, hash] of Object.entries(cursor?.itemHashes ?? {})) {
    if (typeof hash === "string" && hash.length > 0) itemHashes[externalId] = hash;
  }
  const out: ConnectorSyncCursor = { itemHashes };
  const itemSourceUris: Record<string, string> = {};
  for (const [externalId, uri] of Object.entries(cursor?.itemSourceUris ?? {})) {
    if (typeof uri === "string" && uri.length > 0) itemSourceUris[externalId] = uri;
  }
  if (Object.keys(itemSourceUris).length > 0) out.itemSourceUris = itemSourceUris;
  if (typeof cursor?.cursor === "string" && cursor.cursor.length > 0) out.cursor = cursor.cursor;
  return out;
}

function toRecord(row: ConnectorSourceRow): ConnectorSourceRecord {
  const secretKeys = parseJsonObject<string[]>(row.secret_keys_json, []).filter(
    (key): key is string => typeof key === "string",
  );
  const record: ConnectorSourceRecord = {
    id: row.id,
    pluginId: row.plugin_id,
    scopeId: row.scope_id,
    name: row.name,
    config: parseJsonObject<Record<string, unknown>>(row.config_json, {}),
    hasSecrets: secretKeys.length > 0 && row.secrets_ciphertext !== null,
    secretKeys,
    autoSyncMinutes: row.auto_sync_minutes,
    lastStatus: row.last_status as ConnectorStatus,
    consecutiveFailures: row.consecutive_failures,
    documentCount: row.document_count,
    createdAt: row.created_at,
  };
  if (row.last_synced_at !== null) record.lastSyncedAt = row.last_synced_at;
  if (row.last_error !== null) record.lastError = row.last_error;
  if (row.next_sync_due !== null) record.nextSyncDue = row.next_sync_due;
  return record;
}

/**
 * Exponential backoff, in minutes, for a scheduled connector retry.
 *
 * `autoSyncMinutes * 2^(failures - 1)` capped at 24 hours. Callers only use
 * this when `autoSyncMinutes > 0` (a manual source never schedules).
 */
export function connectorBackoffMinutes(autoSyncMinutes: number, failures: number): number {
  const base = Math.min(Math.max(1, Math.round(autoSyncMinutes)), MAX_CONNECTOR_BACKOFF_MINUTES);
  const exponent = Math.max(0, Math.round(failures) - 1);
  return Math.min(base * 2 ** Math.min(exponent, 30), MAX_CONNECTOR_BACKOFF_MINUTES);
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export class ConnectorSourceStore {
  private readonly db: DatabaseHandle;
  private readonly masterKey: Buffer;
  private readonly nowFn: () => number;

  constructor(db: DatabaseHandle, masterKey: Buffer, nowFn: () => number = () => Date.now()) {
    this.db = db;
    this.masterKey = normalizeConnectorMasterKey(masterKey);
    this.nowFn = nowFn;
    this.db.exec(CONNECTOR_SOURCES_SCHEMA);
  }

  list(filter: { scopeId?: string; pluginId?: string } = {}): ConnectorSourceRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter.scopeId !== undefined) {
      clauses.push("scope_id = ?");
      params.push(filter.scopeId);
    }
    if (filter.pluginId !== undefined) {
      clauses.push("plugin_id = ?");
      params.push(filter.pluginId);
    }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM connector_sources${where} ORDER BY created_at, id`)
      .all<ConnectorSourceRow>(...params);
    return rows.map(toRecord);
  }

  get(id: string): ConnectorSourceRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM connector_sources WHERE id = ?")
      .get<ConnectorSourceRow>(id);
    return row ? toRecord(row) : undefined;
  }

  create(input: CreateConnectorSourceInput): ConnectorSourceRecord {
    if (typeof input.scopeId !== "string" || input.scopeId.length === 0) {
      throw invalid("scopeId is required");
    }
    if (typeof input.pluginId !== "string" || input.pluginId.length === 0) {
      throw invalid("pluginId is required");
    }
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (name.length === 0) throw invalid("name is required");
    const config = validateConfig(input.config ?? {});
    const autoSyncMinutes = validateAutoSyncMinutes(input.autoSyncMinutes ?? 0);
    const secrets = input.secrets ? canonicalSecrets(input.secrets) : {};
    const secretKeys = Object.keys(secrets);
    const encrypted = secretKeys.length > 0 ? encryptConnectorSecrets(secrets, this.masterKey) : undefined;
    const id = `conn_${randomUUID().replace(/-/g, "")}`;
    const createdAt = this.nowFn();

    this.db
      .prepare(
        `INSERT INTO connector_sources
         (id, plugin_id, scope_id, name, config_json,
          secrets_ciphertext, secrets_iv, secrets_tag, secret_keys_json,
          cursor_json, auto_sync_minutes, last_synced_at, last_status, last_error,
          consecutive_failures, next_sync_due, document_count, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '{"itemHashes":{}}', ?, NULL, 'idle', NULL, 0, NULL, 0, ?)`,
      )
      .run(
        id,
        input.pluginId,
        input.scopeId,
        name,
        JSON.stringify(config),
        encrypted?.ciphertext ?? null,
        encrypted?.iv ?? null,
        encrypted?.tag ?? null,
        JSON.stringify(secretKeys),
        autoSyncMinutes,
        createdAt,
      );

    return this.get(id) as ConnectorSourceRecord;
  }

  update(id: string, patch: UpdateConnectorSourceInput): ConnectorSourceRecord | undefined {
    const existing = this.get(id);
    if (!existing) return undefined;

    const sets: string[] = [];
    const params: Array<string | number | null> = [];
    if (patch.name !== undefined) {
      const name = patch.name.trim();
      if (name.length === 0) throw invalid("name must not be empty");
      sets.push("name = ?");
      params.push(name);
    }
    if (patch.config !== undefined) {
      sets.push("config_json = ?");
      params.push(JSON.stringify(validateConfig(patch.config)));
    }
    if (patch.autoSyncMinutes !== undefined) {
      const minutes = validateAutoSyncMinutes(patch.autoSyncMinutes);
      sets.push("auto_sync_minutes = ?");
      params.push(minutes);
      // Cancel a pending retry when the schedule is turned off.
      if (minutes === 0) sets.push("next_sync_due = NULL");
    }
    if (patch.secrets !== undefined) {
      if (patch.secrets === null) {
        sets.push(
          "secrets_ciphertext = NULL",
          "secrets_iv = NULL",
          "secrets_tag = NULL",
          "secret_keys_json = '[]'",
        );
      } else {
        const secrets = canonicalSecrets(patch.secrets);
        const secretKeys = Object.keys(secrets);
        if (secretKeys.length === 0) {
          sets.push(
            "secrets_ciphertext = NULL",
            "secrets_iv = NULL",
            "secrets_tag = NULL",
            "secret_keys_json = '[]'",
          );
        } else {
          const encrypted = encryptConnectorSecrets(secrets, this.masterKey);
          sets.push(
            "secrets_ciphertext = ?",
            "secrets_iv = ?",
            "secrets_tag = ?",
            "secret_keys_json = ?",
          );
          params.push(
            encrypted.ciphertext,
            encrypted.iv,
            encrypted.tag,
            JSON.stringify(secretKeys),
          );
        }
      }
    }

    if (sets.length === 0) return existing;
    params.push(id);
    this.db
      .prepare(`UPDATE connector_sources SET ${sets.join(", ")} WHERE id = ?`)
      .run(...params);
    return this.get(id);
  }

  delete(id: string): boolean {
    const result = this.db
      .prepare("DELETE FROM connector_sources WHERE id = ?")
      .run(id);
    return Number(result.changes) > 0;
  }

  /** The one explicit plaintext escape hatch. Returns `{}` when no secrets exist. */
  decryptSecretsFor(id: string): Record<string, string> {
    const row = this.db
      .prepare("SELECT * FROM connector_sources WHERE id = ?")
      .get<ConnectorSourceRow>(id);
    if (!row) return {};
    if (!row.secrets_ciphertext || !row.secrets_iv || !row.secrets_tag) return {};
    return decryptConnectorSecrets(
      row.secrets_ciphertext,
      row.secrets_iv,
      row.secrets_tag,
      this.masterKey,
    );
  }

  getCursor(id: string): ConnectorSyncCursor {
    const row = this.db
      .prepare("SELECT cursor_json FROM connector_sources WHERE id = ?")
      .get<{ cursor_json: string }>(id);
    return normalizedCursor(parseJsonObject<ConnectorSyncCursor>(row?.cursor_json, { itemHashes: {} }));
  }

  saveCursor(id: string, cursor: ConnectorSyncCursor): void {
    this.db
      .prepare("UPDATE connector_sources SET cursor_json = ? WHERE id = ?")
      .run(JSON.stringify(normalizedCursor(cursor)), id);
  }

  /**
   * Update the status columns.
   *
   * `error` is scrubbed of every stored secret before it lands in SQLite;
   * passing `error: null` clears a previous error. Entering `syncing` always
   * clears the previous error so the UI shows a fresh attempt, and
   * `last_synced_at` only advances on an explicit `syncedAt` from a successful
   * run — a failed or aborted attempt is not a sync.
   */
  markStatus(
    id: string,
    status: ConnectorStatus,
    extra: { error?: string | null; syncedAt?: number; documentCount?: number } = {},
  ): void {
    const sets = ["last_status = ?"];
    const params: Array<string | number | null> = [status];
    if (extra.syncedAt !== undefined) {
      sets.push("last_synced_at = ?");
      params.push(Math.round(extra.syncedAt));
    }
    if (extra.documentCount !== undefined) {
      sets.push("document_count = ?");
      params.push(Math.max(0, Math.round(extra.documentCount)));
    }
    if (status === "syncing") {
      sets.push("last_error = NULL");
    } else if (extra.error !== undefined) {
      if (extra.error === null) {
        sets.push("last_error = NULL");
      } else {
        sets.push("last_error = ?");
        params.push(scrubConnectorSecrets(extra.error, this.decryptSecretsFor(id)));
      }
    }
    params.push(id);
    this.db
      .prepare(`UPDATE connector_sources SET ${sets.join(", ")} WHERE id = ?`)
      .run(...params);
  }

  /**
   * Record a failed sync: increment the failure streak, scrub the error, and
   * schedule an exponentially backed-off retry (never for manual sources).
   * `last_synced_at` deliberately stays untouched — the attempt did not sync.
   */
  recordFailure(id: string, errorMessage: string): void {
    const row = this.db
      .prepare("SELECT auto_sync_minutes, consecutive_failures FROM connector_sources WHERE id = ?")
      .get<{ auto_sync_minutes: number; consecutive_failures: number }>(id);
    if (!row) return;
    const now = this.nowFn();
    const failures = row.consecutive_failures + 1;
    const nextSyncDue =
      row.auto_sync_minutes > 0
        ? now + connectorBackoffMinutes(row.auto_sync_minutes, failures) * 60_000
        : null;
    this.db
      .prepare(
        `UPDATE connector_sources
         SET last_status = 'error', last_error = ?,
             consecutive_failures = ?, next_sync_due = ?
         WHERE id = ?`,
      )
      .run(
        scrubConnectorSecrets(errorMessage, this.decryptSecretsFor(id)),
        failures,
        nextSyncDue,
        id,
      );
  }

  /** Record a successful sync: reset the failure streak and schedule the next run. */
  recordSuccess(id: string, extra: { syncedAt?: number; documentCount?: number } = {}): void {
    const row = this.db
      .prepare("SELECT auto_sync_minutes FROM connector_sources WHERE id = ?")
      .get<{ auto_sync_minutes: number }>(id);
    if (!row) return;
    const now = extra.syncedAt !== undefined ? Math.round(extra.syncedAt) : this.nowFn();
    const nextSyncDue =
      row.auto_sync_minutes > 0 ? now + row.auto_sync_minutes * 60_000 : null;
    const sets = [
      "last_status = 'ok'",
      "last_error = NULL",
      "last_synced_at = ?",
      "consecutive_failures = 0",
      "next_sync_due = ?",
    ];
    const params: Array<string | number | null> = [now, nextSyncDue];
    if (extra.documentCount !== undefined) {
      sets.push("document_count = ?");
      params.push(Math.max(0, Math.round(extra.documentCount)));
    }
    params.push(id);
    this.db
      .prepare(`UPDATE connector_sources SET ${sets.join(", ")} WHERE id = ?`)
      .run(...params);
  }
}
