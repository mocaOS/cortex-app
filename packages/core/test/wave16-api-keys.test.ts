/**
 * Wave 16B — scoped API key store.
 *
 * Everything runs against a real in-memory SQLite database created by
 * `CortexEngine`, so the assertions cover the actual `api_keys` table shape:
 * hash-only storage, prefix-shaped secrets, usage accounting, revocation and
 * the pure role/scope authorization helpers.
 */

import { describe, expect, test } from "bun:test";

import {
  API_KEY_PREFIXES,
  ApiKeyStore,
  authorizeApiKey,
  keyAllowsScope,
  roleSatisfies,
  type ApiKeyRecord,
} from "../src/api-keys.ts";
import { sha256Hex } from "../src/crypto.ts";
import { CortexEngine } from "../src/index.ts";

function setup() {
  const engine = new CortexEngine();
  let clock = 1_700_000_000_000;
  const store = new ApiKeyStore(engine.db, () => (clock += 1_000));
  return { engine, store };
}

function rows(engine: CortexEngine): Record<string, unknown>[] {
  return engine.db.prepare(`SELECT * FROM api_keys`).all<Record<string, unknown>>();
}

function keyOf(record: ApiKeyRecord, raw: string): string {
  expect(raw.startsWith(API_KEY_PREFIXES[record.role])).toBe(true);
  return raw.slice(API_KEY_PREFIXES[record.role].length);
}

describe("ApiKeyStore — creation and hash-only storage", () => {
  test("generates role-specific prefixes and stores only the SHA-256 hash", () => {
    const { engine, store } = setup();
    const created = (["read", "ingest", "write", "admin"] as const).map((role) => {
      const result = store.create({ name: `key ${role}`, role });
      expect(result.record.role).toBe(role);
      expect(result.record.isActive).toBe(true);
      expect(result.record.requestCount).toBe(0);
      expect(result.record.scopes).toEqual(["*"]);
      expect(result.record.principalId.startsWith("agent:key_")).toBe(true);
      expect(result.key.startsWith(API_KEY_PREFIXES[role])).toBe(true);
      expect(result.record.keyPrefix).toBe(`${result.key.slice(0, 18)}...`);
      expect(keyOf(result.record, result.key)).toMatch(/^[0-9a-f]{48}$/);
      return result;
    });

    const stored = rows(engine);
    expect(stored).toHaveLength(created.length);
    for (const result of created) {
      const row = stored.find((candidate) => candidate.id === result.record.id);
      expect(row).toBeDefined();
      expect(row?.key_hash).toBe(sha256Hex(result.key));
      expect(row?.key_prefix).toBe(result.record.keyPrefix);
      expect(row?.scopes_json).toBe(JSON.stringify(["*"]));
      expect(row?.is_active).toBe(1);
    }

    // Raw secrets never appear in any stored column.
    for (const result of created) {
      const serialized = JSON.stringify(stored);
      expect(serialized).not.toContain(result.key);
    }
  });

  test("list() returns records newest first and never leaks hashes", () => {
    const { store } = setup();
    const first = store.create({ name: "first", role: "read" });
    const second = store.create({ name: "second", role: "write", scopes: ["scope:team", " "] });
    const third = store.create({ name: "third", role: "admin", scopes: ["scope:team", "scope:team"] });

    expect(second.record.scopes).toEqual(["scope:team"]);
    expect(third.record.scopes).toEqual(["scope:team"]);

    const listed = store.list();
    expect(listed.map((record) => record.id)).toEqual([
      third.record.id,
      second.record.id,
      first.record.id,
    ]);
    for (const record of listed) {
      expect(Object.keys(record)).not.toContain("keyHash");
      expect(Object.keys(record)).not.toContain("key");
    }

    const serialized = JSON.stringify(listed);
    for (const result of [first, second, third]) {
      expect(serialized).not.toContain(sha256Hex(result.key));
      expect(serialized).not.toContain(result.key);
    }

    expect(store.get(second.record.id)?.name).toBe("second");
    expect(store.get("key_missing")).toBeUndefined();
  });

  test("rejects malformed input", () => {
    const { store } = setup();
    expect(() => store.create({ name: "   ", role: "read" })).toThrow(/name/);
    expect(() => store.create({ name: "x".repeat(121), role: "read" })).toThrow(/name/);
    expect(() => store.create({ name: "bad role", role: "root" as unknown as "read" })).toThrow(/role/);
    expect(store.list()).toHaveLength(0);
  });

  test("hasActiveKeys() tracks the active set", () => {
    const { store } = setup();
    expect(store.hasActiveKeys()).toBe(false);
    const { record } = store.create({ name: "live", role: "read" });
    expect(store.hasActiveKeys()).toBe(true);
    store.update(record.id, { isActive: false });
    expect(store.hasActiveKeys()).toBe(false);
    store.update(record.id, { isActive: true });
    expect(store.hasActiveKeys()).toBe(true);
    store.revoke(record.id);
    expect(store.hasActiveKeys()).toBe(false);
  });
});

describe("ApiKeyStore — verification and usage accounting", () => {
  test("verifies an active key and records usage", () => {
    const { store } = setup();
    const { key, record } = store.create({ name: "usage", role: "ingest" });

    expect(store.verify(undefined).ok).toBe(false);
    expect(store.verify(key, { recordUsage: false })).toEqual({ ok: true, record });

    const first = store.verify(key);
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error("expected ok");
    expect(first.record.requestCount).toBe(1);
    expect(first.record.lastUsedAt).toBeGreaterThan(record.createdAt);

    const second = store.verify(`  ${key}  `);
    if (!second.ok) throw new Error("expected ok");
    expect(second.record.requestCount).toBe(2);
    expect(store.get(record.id)?.requestCount).toBe(2);
    expect(store.get(record.id)?.lastUsedAt).toBe(second.record.lastUsedAt);
  });

  test("rejects missing, invalid, inactive and revoked keys", () => {
    const { store } = setup();
    const { key, record } = store.create({ name: "reject", role: "read" });

    expect(store.verify(null)).toEqual({ ok: false, reason: "missing" });
    expect(store.verify("")).toEqual({ ok: false, reason: "missing" });
    expect(store.verify("   ")).toEqual({ ok: false, reason: "missing" });
    expect(store.verify("cortex_ro_deadbeef")).toEqual({ ok: false, reason: "invalid" });
    expect(store.verify(key.replace(/.$/, (c) => (c === "0" ? "1" : "0")))).toEqual({
      ok: false,
      reason: "invalid",
    });

    store.update(record.id, { isActive: false });
    expect(store.verify(key)).toEqual({ ok: false, reason: "inactive" });
    expect(store.get(record.id)?.requestCount).toBe(0);

    store.update(record.id, { isActive: true });
    expect(store.revoke(record.id)).toBe(true);
    expect(store.verify(key)).toEqual({ ok: false, reason: "revoked" });
    expect(store.verify(key, { recordUsage: false })).toEqual({ ok: false, reason: "revoked" });

    // Revocation is idempotent and pins the original timestamp.
    const revokedAt = store.get(record.id)?.revokedAt;
    expect(store.revoke(record.id)).toBe(true);
    expect(store.get(record.id)?.revokedAt).toBe(revokedAt);
    expect(store.revoke("key_missing")).toBe(false);
  });
});

describe("ApiKeyStore — update, revoke and delete", () => {
  test("toggles isActive, renames and rescopes a live key", () => {
    const { store } = setup();
    const { key, record } = store.create({ name: "before", role: "read" });

    const disabled = store.update(record.id, { isActive: false });
    expect(disabled?.isActive).toBe(false);
    expect(store.verify(key).ok).toBe(false);

    const enabled = store.update(record.id, {
      isActive: true,
      name: "  after  ",
      role: "write",
      scopes: ["scope:team", "scope:private"],
    });
    expect(enabled?.name).toBe("after");
    expect(enabled?.role).toBe("write");
    expect(enabled?.scopes).toEqual(["scope:team", "scope:private"]);
    expect(enabled?.isActive).toBe(true);
    expect(enabled?.createdAt).toBe(record.createdAt);

    const verified = store.verify(key);
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.record.name).toBe("after");
      expect(verified.record.role).toBe("write");
    }

    expect(store.update("key_missing", { name: "ghost" })).toBeUndefined();
  });

  test("update() refuses revoked keys; delete() is a hard delete", () => {
    const { engine, store } = setup();
    const { key, record } = store.create({ name: "revoked", role: "ingest" });
    store.revoke(record.id);

    expect(store.update(record.id, { name: "too late" })).toBeUndefined();
    expect(store.get(record.id)?.name).toBe("revoked");
    expect(store.list()).toHaveLength(0);
    expect(store.list({ includeRevoked: true })).toHaveLength(1);
    expect(store.list({ includeRevoked: true })[0]?.revokedAt).toBeDefined();

    expect(store.delete(record.id)).toBe(true);
    expect(store.get(record.id)).toBeUndefined();
    expect(store.list({ includeRevoked: true })).toHaveLength(0);
    expect(store.delete(record.id)).toBe(false);
    expect(rows(engine)).toHaveLength(0);
    expect(store.verify(key)).toEqual({ ok: false, reason: "invalid" });
  });
});

describe("ApiKeyStore — pure authorization helpers", () => {
  function recordWith(role: ApiKeyRecord["role"], scopes: string[]): ApiKeyRecord {
    return {
      id: "key_test",
      name: "test",
      keyPrefix: "cortex_ro_01234567...",
      role,
      scopes,
      principalId: "agent:key_test",
      isActive: true,
      requestCount: 0,
      createdAt: 0,
    };
  }

  test("roleSatisfies() enforces admin > write > ingest > read", () => {
    expect(roleSatisfies("admin", "admin")).toBe(true);
    expect(roleSatisfies("admin", "write")).toBe(true);
    expect(roleSatisfies("admin", "ingest")).toBe(true);
    expect(roleSatisfies("admin", "read")).toBe(true);

    expect(roleSatisfies("write", "admin")).toBe(false);
    expect(roleSatisfies("write", "write")).toBe(true);
    expect(roleSatisfies("write", "ingest")).toBe(true);
    expect(roleSatisfies("write", "read")).toBe(true);

    expect(roleSatisfies("ingest", "admin")).toBe(false);
    expect(roleSatisfies("ingest", "write")).toBe(false);
    expect(roleSatisfies("ingest", "ingest")).toBe(true);
    expect(roleSatisfies("ingest", "read")).toBe(true);

    expect(roleSatisfies("read", "read")).toBe(true);
    expect(roleSatisfies("read", "ingest")).toBe(false);
    expect(roleSatisfies("read", "write")).toBe(false);
    expect(roleSatisfies("read", "admin")).toBe(false);
  });

  test("keyAllowsScope() honours wildcard, explicit scopes and unscoped calls", () => {
    const wildcard = recordWith("read", ["*"]);
    const team = recordWith("read", ["scope:team"]);

    expect(keyAllowsScope(wildcard)).toBe(true);
    expect(keyAllowsScope(wildcard, "scope:private")).toBe(true);
    expect(keyAllowsScope(team, "scope:team")).toBe(true);
    expect(keyAllowsScope(team, "scope:private")).toBe(false);
    expect(keyAllowsScope(team)).toBe(true);
    expect(keyAllowsScope(recordWith("read", []), "scope:team")).toBe(false);
  });

  test("authorizeApiKey() combines role hierarchy and scope allowlists", () => {
    expect(authorizeApiKey(recordWith("read", ["*"]), "read")).toEqual({ allowed: true });
    for (const required of ["ingest", "write", "admin"] as const) {
      expect(authorizeApiKey(recordWith("read", ["*"]), required)).toEqual({
        allowed: false,
        code: "insufficient_role",
        message: expect.stringContaining(required),
      });
    }

    expect(authorizeApiKey(recordWith("ingest", ["*"]), "read")).toEqual({ allowed: true });
    expect(authorizeApiKey(recordWith("ingest", ["*"]), "ingest")).toEqual({ allowed: true });
    expect(authorizeApiKey(recordWith("ingest", ["*"]), "write")).toMatchObject({
      allowed: false,
      code: "insufficient_role",
    });
    expect(authorizeApiKey(recordWith("ingest", ["*"]), "admin")).toMatchObject({
      allowed: false,
      code: "insufficient_role",
    });

    for (const required of ["read", "ingest", "write", "admin"] as const) {
      expect(authorizeApiKey(recordWith("admin", ["*"]), required)).toEqual({ allowed: true });
    }

    expect(authorizeApiKey(recordWith("admin", ["scope:team"]), "read", "scope:team")).toEqual({
      allowed: true,
    });
    expect(authorizeApiKey(recordWith("admin", ["scope:team"]), "read", "scope:private")).toEqual({
      allowed: false,
      code: "scope_forbidden",
      message: expect.stringContaining("scope:private"),
    });
    expect(authorizeApiKey(recordWith("admin", ["*"]), "read", "scope:private")).toEqual({
      allowed: true,
    });
  });
});
