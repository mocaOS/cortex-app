/**
 * Offline verification of a portable, hash-chained, Ed25519-signed audit trail.
 *
 * This module is deliberately independent of the system under test: it imports
 * nothing from `@mocaos/cortex-core` and uses only `node:crypto`, so a third
 * party can re-verify an exported audit bundle on a machine that has no access
 * to the store that produced it.
 *
 * Wire contract (documented in README.md):
 *   body        = { seq, scopeId, entryType, targetId, payloadHash, prevHash,
 *                   signedBy, createdAt }        // targetId is null when absent
 *   entryHash   = sha256hex(canonicalJson(body))  // canonicalJson = sorted keys
 *   signature   = base64/hex Ed25519 over the UTF-8 entryHash hex string
 *   genesis     = the first entry's prevHash is 64 zero characters
 *
 * Nothing in the body carries plaintext content, source text or quotes.
 */

import { createHash, createPublicKey, verify as verifyEd25519 } from "node:crypto";

export interface AuditEntryBody {
  seq: number;
  scopeId: string;
  entryType: string;
  targetId?: string | null;
  payloadHash: string;
  prevHash: string;
  signedBy: string;
  createdAt: number;
}

export interface PortableAuditEntry extends AuditEntryBody {
  entryHash: string;
  /** Hex-encoded Ed25519 signature over the UTF-8 `entryHash` string. */
  signature: string;
  /** SPKI PEM of the signer, exported with the bundle for offline checks. */
  publicKeyPem?: string;
}

export interface PortableAudit {
  entries: PortableAuditEntry[];
  headHash?: string;
}

export interface AuditVerification {
  ok: boolean;
  failures: string[];
  entries: number;
  signaturesVerified: number;
  hashLinksVerified: number;
  forgetEntries: number;
}

export const ZERO_HASH = "0".repeat(64);

/** Deterministic JSON with sorted object keys (recursively). */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalValue(value));
}

function canonicalValue(value: unknown): unknown {
  if (value === null) return null;
  const type = typeof value;
  if (type === "string" || type === "boolean") return value;
  if (type === "number") {
    if (!Number.isFinite(value as number)) throw new TypeError("canonicalJson: non-finite number");
    return value;
  }
  if (value instanceof Uint8Array) return Buffer.from(value).toString("base64");
  if (Array.isArray(value)) return value.map((item) => canonicalValue(item));
  if (type === "object") {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const child = record[key];
      if (child === undefined) continue;
      out[key] = canonicalValue(child);
    }
    return out;
  }
  throw new TypeError(`canonicalJson: unsupported value type ${type}`);
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export function auditEntryHash(entry: AuditEntryBody): string {
  return sha256Hex(
    canonicalJson({
      seq: entry.seq,
      scopeId: entry.scopeId,
      entryType: entry.entryType,
      targetId: entry.targetId ?? null,
      payloadHash: entry.payloadHash,
      prevHash: entry.prevHash,
      signedBy: entry.signedBy,
      createdAt: entry.createdAt,
    }),
  );
}

/**
 * Verifies the exported chain with no network calls and no store cooperation:
 * every entry hash is recomputed from its public body, every signature is
 * checked against the exported SPKI PEM, and every `prevHash` must equal the
 * previous entry's `entryHash` (genesis = 64 zeros).
 */
export function verifyPortableAudit(audit: PortableAudit | undefined): AuditVerification {
  const failures: string[] = [];
  const entries = audit?.entries ?? [];
  if (!Array.isArray(entries) || entries.length === 0) {
    return {
      ok: false,
      failures: ["audit bundle has no entries"],
      entries: 0,
      signaturesVerified: 0,
      hashLinksVerified: 0,
      forgetEntries: 0,
    };
  }
  let previousHash = ZERO_HASH;
  let signaturesVerified = 0;
  let hashLinksVerified = 0;
  let forgetEntries = 0;

  for (const [index, entry] of entries.entries()) {
    if (!entry || typeof entry !== "object") {
      failures.push(`entry ${index}: missing`);
      continue;
    }
    const label = `audit ${entry.seq ?? index}`;
    if (entry.entryType === "forget") forgetEntries += 1;

    if (!/^[0-9a-f]{64}$/i.test(entry.payloadHash ?? "")) {
      failures.push(`${label}: payload_hash is not sha256 hex`);
    }
    const expected = auditEntryHash(entry);
    if (entry.entryHash !== expected) {
      failures.push(`${label}: entry_hash mismatch`);
    }
    if (entry.prevHash !== previousHash) {
      failures.push(`${label}: prev_hash does not link to the previous entry`);
    } else {
      hashLinksVerified += 1;
    }
    if (!entry.publicKeyPem) {
      failures.push(`${label}: signer public key not exported`);
    } else {
      try {
        const key = createPublicKey(entry.publicKeyPem);
        const ok = verifyEd25519(
          null,
          Buffer.from(String(entry.entryHash), "utf8"),
          key,
          Buffer.from(String(entry.signature), "hex"),
        );
        if (ok) signaturesVerified += 1;
        else failures.push(`${label}: signature invalid`);
      } catch (error) {
        failures.push(`${label}: signature unreadable (${(error as Error).message})`);
      }
    }
    previousHash = entry.entryHash;
  }

  const headHash = previousHash;
  if (audit?.headHash && audit.headHash !== headHash) {
    failures.push("audit head_hash does not match the last entry");
  }
  return {
    ok: failures.length === 0,
    failures,
    entries: entries.length,
    signaturesVerified,
    hashLinksVerified,
    forgetEntries,
  };
}
