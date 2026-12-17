/**
 * Wave 32 — standalone, signed deletion certificates.
 *
 * A `forget()` call leaves three durable, independently verifiable artefacts:
 * a signed value-keyed tombstone, a hash-chained `forget` audit entry and the
 * retracted/wiped evidence row. An auditor or a data-protection officer
 * however needs one portable receipt that ties those artefacts together and
 * proves *what was deleted, when, by whom, under what reason, and that the
 * deletion actually happened* — without ever re-exposing the deleted value.
 *
 * This module issues exactly that receipt:
 *
 *  - `issueDeletionCertificate()` reads the governed rows once (tombstone,
 *    evidence status/payload, matching `forget` audit entry) and runs
 *    `engine.verifyAuditChain()`, then signs a canonical payload with the
 *    issuer's Ed25519 key. The certificate carries hashes only — never
 *    plaintext, never ciphertext, never key material.
 *  - Additive `cryptographicProofs` bundle the exact tombstone signing
 *    preimage/signature, the exact `forget` audit-row canonical preimage,
 *    hash/signature and an explicit shred-scope attestation so an offline
 *    verifier can re-check the real Ed25519/SHA-256 artefacts rather than
 *    trusting issuer-asserted booleans. Legacy certificates without the
 *    bundle still verify at `issuer_signature_only` proof level.
 *  - `verifyDeletionCertificateOffline()` is a pure function: zero database
 *    access, zero network access, so a third party can verify an exported
 *    certificate offline and see exactly which checks passed.
 *  - `verifyDeletionCertificate()` is the backwards-compatible
 *    `{ valid, issues }` wrapper over the offline verifier.
 *  - `renderDeletionCertificateMarkdown()` renders an auditor-ready receipt.
 *
 * The certificate is content-free by construction: `valueHash` is the
 * normalized SHA-256 value key the tombstone ledger already compares on, and
 * every other field is an id, a hash, a signature, a boolean or a timestamp.
 */

import { createPublicKey } from "node:crypto";

import type { CortexEngine } from "./engine.ts";
import { canonicalize, sha256Hex, signPayload, verifySignature } from "./crypto.ts";
import { CortexError, type PrincipalKeypair } from "./types.ts";

export const DELETION_CERT_SCHEMA_VERSION = "cortex/deletion-certificate@1";

/** Exact, honest scope of the local shred attestation. */
export const DELETION_CERT_REPLICA_LIMITATIONS_NOTE =
  "Offline certificate attests local store key destruction at issuance time only; " +
  "it cannot prove erasure on unacknowledged offline backups or replicas.";

export type DeletionShredScope =
  | "evidence_shredded"
  | "belief_only_retracted"
  | "tombstone_only"
  | "unshredded";

/**
 * The exact tombstone signing preimage and its Ed25519 signature, bound to the
 * public key that verified it. `canonicalPayload` is the canonical JSON string
 * the gateway signed (`tombstoneSigningBody`); `payloadHash` is its SHA-256.
 */
export interface TombstoneSignatureProof {
  canonicalPayload: string;
  payloadHash: string;
  signature: string;
  signerPrincipalId: string;
  /** Raw 32-byte Ed25519 public key as 64 lowercase hex chars. */
  signerPublicKeyHex: string;
}

/**
 * The exact canonical preimage used by `audit_log` in the gateway:
 * `canonicalize({ seq, scopeId, entryType, targetId, payloadHash, prevHash,
 * signedBy, createdAt })`. `entryHash` is SHA-256 over `canonicalPayload`; the
 * Ed25519 signature is over `entryHash`.
 */
export interface ForgetAuditEntryProof {
  seq: number;
  prevHash: string;
  entryHash: string;
  action: string;
  targetId: string | null;
  scopeId: string;
  timestamp: number;
  principalId: string;
  payloadHash: string;
  signature: string;
  /** Raw 32-byte Ed25519 public key as 64 lowercase hex chars. */
  signerPublicKeyHex: string;
  canonicalPayload: string;
}

/** Explicit, content-free attestation of what the local store shredded. */
export interface ShredScopeProof {
  shredScope: DeletionShredScope;
  encryptionKeysRemaining: number;
  undecryptableVerified: boolean;
  replicaLimitationsNote: string;
}

export interface DeletionCryptographicProofs {
  tombstone: TombstoneSignatureProof;
  forgetAuditEntry?: ForgetAuditEntryProof;
  shredScope: ShredScopeProof;
}

/** Alias kept for callers that prefer the shorter name. */
export type CryptographicProofs = DeletionCryptographicProofs;

export interface SignedDeletionCertificate {
  schemaVersion: "cortex/deletion-certificate@1";
  /** `dcert_<first 16 hex of payloadHash>`. */
  certificateId: string;
  issuedAt: number;
  issuerPrincipalId: string;
  issuerPublicKeyPem: string;
  scopeId: string;
  tombstoneId: string;
  /** Normalized SHA-256 value key of the deleted value — never plaintext. */
  valueHash: string;
  /** Evidence / belief id the tombstone was written against, when known. */
  targetId?: string;
  reason: string;
  tombstoneCreatedAt: number;
  tombstoneSignature: string;
  tombstoneSignedBy: string;
  /** True when the target evidence row is retracted and its payload is wiped. */
  cryptoShredded: boolean;
  auditEntrySeq?: number;
  auditEntryHash?: string;
  auditPrevHash?: string;
  auditChainVerified: boolean;
  /**
   * Additive, content-free proof bundle. Legacy v1 certificates may omit it;
   * those verify at `proofLevel: "issuer_signature_only"`.
   */
  cryptographicProofs?: DeletionCryptographicProofs;
  /** SHA-256 over the canonical JSON payload (all fields above). */
  payloadHash: string;
  /** Ed25519 signature over `payloadHash` by the issuing principal. */
  signature: string;
}

/**
 * The signed payload: every certificate field except the three values that are
 * derived from it (`certificateId`, `payloadHash`, `signature`).
 */
export type DeletionCertificatePayload = Omit<
  SignedDeletionCertificate,
  "certificateId" | "payloadHash" | "signature"
>;

export interface IssueDeletionCertificateOptions {
  tombstoneId: string;
  /** Defaults to the engine clock so tests stay deterministic. */
  issuedAt?: number;
}

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/**
 * Extract the raw 32-byte Ed25519 public key from a PEM SPKI key as 64
 * lowercase hex chars. Returns `undefined` when the PEM is not an Ed25519 key.
 */
export function ed25519PublicKeyHexFromPem(publicKeyPem: string): string | undefined {
  try {
    const key = createPublicKey(publicKeyPem);
    const der = key.export({ type: "spki", format: "der" }) as Buffer;
    if (der.length < 32) return undefined;
    return der.subarray(der.length - 32).toString("hex");
  } catch {
    return undefined;
  }
}

function pemFromEd25519PublicKeyHex(hex: string): string | undefined {
  if (typeof hex !== "string" || !/^[0-9a-f]{64}$/.test(hex)) return undefined;
  try {
    const der = Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(hex, "hex")]);
    const key = createPublicKey({ key: der, format: "der", type: "spki" });
    return key.export({ type: "spki", format: "pem" }).toString();
  } catch {
    return undefined;
  }
}

/** Canonical payload of a certificate (deterministic key order). */
export function deletionCertificatePayload(
  cert: DeletionCertificatePayload,
): DeletionCertificatePayload {
  const payload: DeletionCertificatePayload = {
    schemaVersion: DELETION_CERT_SCHEMA_VERSION,
    issuedAt: cert.issuedAt,
    issuerPrincipalId: cert.issuerPrincipalId,
    issuerPublicKeyPem: cert.issuerPublicKeyPem,
    scopeId: cert.scopeId,
    tombstoneId: cert.tombstoneId,
    valueHash: cert.valueHash,
    reason: cert.reason,
    tombstoneCreatedAt: cert.tombstoneCreatedAt,
    tombstoneSignature: cert.tombstoneSignature,
    tombstoneSignedBy: cert.tombstoneSignedBy,
    cryptoShredded: cert.cryptoShredded,
    auditChainVerified: cert.auditChainVerified,
  };
  if (cert.targetId !== undefined) payload.targetId = cert.targetId;
  if (cert.auditEntrySeq !== undefined) payload.auditEntrySeq = cert.auditEntrySeq;
  if (cert.auditEntryHash !== undefined) payload.auditEntryHash = cert.auditEntryHash;
  if (cert.auditPrevHash !== undefined) payload.auditPrevHash = cert.auditPrevHash;
  if (cert.cryptographicProofs !== undefined) {
    payload.cryptographicProofs = cert.cryptographicProofs;
  }
  return payload;
}

/** `dcert_` + the first 16 hex chars of the payload hash. */
export function deletionCertificateIdFor(payloadHash: string): string {
  return `dcert_${payloadHash.slice(0, 16)}`;
}

/**
 * A reason is operator free text; strip control characters so an issued
 * certificate can never fail its own `verifyDeletionCertificate()` and a blank
 * reason still yields a truthful field.
 */
function sanitizeReason(reason: string): string {
  const cleaned = String(reason ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > 0 ? cleaned : "retracted";
}

interface TombstoneRow {
  id: string;
  scope_id: string;
  value_hash: string;
  target_id: string | null;
  reason: string;
  signed_by: string;
  signature: string;
  created_at: number;
  seq: number;
}

interface EvidenceShredRow {
  status: string;
  content: string | null;
}

interface ForgetAuditRow {
  seq: number;
  scope_id: string;
  entry_type: string;
  target_id: string | null;
  payload_hash: string;
  prev_hash: string;
  entry_hash: string;
  signature: string;
  signed_by: string;
  created_at: number;
}

/**
 * Issue a signed, content-free deletion certificate for one tombstone.
 *
 * Reads the tombstone by id (throwing `CortexError("not_found", ...)` when it
 * does not exist), inspects whether the tombstoned evidence/belief row is
 * retracted and (for evidence) crypto-shredded, locates the matching `forget`
 * audit entry, verifies the whole audit chain, bundles the raw cryptographic
 * preimages/signatures, then signs the canonical payload with `issuer`.
 */
export function issueDeletionCertificate(
  engine: CortexEngine,
  issuer: PrincipalKeypair,
  options: IssueDeletionCertificateOptions,
): SignedDeletionCertificate {
  if (typeof options?.tombstoneId !== "string" || options.tombstoneId.length === 0) {
    throw new CortexError("not_found", "tombstoneId is required", { tombstoneId: options?.tombstoneId });
  }
  const gateway = engine.writeGateway;
  const tombstone = gateway.get<TombstoneRow>("SELECT * FROM tombstones WHERE id = ?", [
    options.tombstoneId,
  ]);
  if (!tombstone) {
    throw new CortexError("not_found", `tombstone ${options.tombstoneId} not found`, {
      tombstoneId: options.tombstoneId,
    });
  }

  // Crypto-shredding evidence requires ALL THREE conditions: the target row is
  // retracted, its plaintext column is NULL *and* the per-record AES key row is
  // gone, so `getEvidence()` can no longer decrypt anything.
  //
  // The middle condition alone is a false positive: evidence recorded with the
  // default `cryptoShred: true` already stores `content = NULL` while keeping
  // ciphertext + key in `encryption_keys`. `forget({ cryptoShred: false })`
  // retracts that row without wiping it, so the plaintext is STILL recoverable.
  //
  // Belief-only retractions have no evidence/encryption_keys row; they are
  // reported honestly as `belief_only_retracted` rather than as a failed shred.
  let cryptoShredded = false;
  let shredScope: DeletionShredScope = "tombstone_only";
  let encryptionKeysRemaining = 0;
  let undecryptableVerified = false;
  if (tombstone.target_id) {
    const evidence = gateway.get<EvidenceShredRow>(
      "SELECT status, content FROM evidence WHERE id = ?",
      [tombstone.target_id],
    );
    const keys = gateway.get<{ n: number | null }>(
      "SELECT COUNT(*) AS n FROM encryption_keys WHERE evidence_id = ?",
      [tombstone.target_id],
    );
    encryptionKeysRemaining = Number(keys?.n ?? 0);
    if (evidence) {
      if (evidence.status === "retracted" && evidence.content === null) {
        let decryptedKnown = false;
        let decrypted: string | null = null;
        try {
          decryptedKnown = true;
          decrypted = engine.getEvidence(tombstone.target_id)?.content ?? null;
        } catch {
          decryptedKnown = false;
        }
        cryptoShredded =
          encryptionKeysRemaining === 0 &&
          decryptedKnown &&
          (decrypted === null || decrypted === "" || decrypted === undefined);
        undecryptableVerified = cryptoShredded;
      }
      shredScope = cryptoShredded ? "evidence_shredded" : "unshredded";
    } else {
      const belief = gateway.get<{ standing: string }>(
        "SELECT standing FROM beliefs WHERE id = ?",
        [tombstone.target_id],
      );
      if (belief) {
        shredScope = belief.standing === "retracted" ? "belief_only_retracted" : "unshredded";
        undecryptableVerified = false;
      } else {
        shredScope = "tombstone_only";
      }
    }
  }

  // The `forget` audit entry that recorded this deletion, when it can be tied
  // to the tombstone's target.
  let auditEntry: ForgetAuditRow | undefined;
  if (tombstone.target_id) {
    auditEntry = gateway.get<ForgetAuditRow>(
      `SELECT seq, scope_id, entry_type, target_id, payload_hash, prev_hash,
              entry_hash, signature, signed_by, created_at
       FROM audit_log
       WHERE scope_id = ? AND entry_type = 'forget' AND target_id = ?
       ORDER BY seq DESC LIMIT 1`,
      [tombstone.scope_id, tombstone.target_id],
    );
  }

  const auditChainVerified = engine.verifyAuditChain().ok;

  // Exact cryptographic artefacts, content-free: canonical JSON preimages and
  // hashes/signatures only. Re-verifiable offline without the store.
  const tombstoneSignerPublicKeyHex = (() => {
    const principal = gateway.getPrincipal(tombstone.signed_by);
    return principal ? ed25519PublicKeyHexFromPem(principal.publicKeyPem) ?? "" : "";
  })();
  const tombstoneCanonicalPayload = canonicalize({
    id: tombstone.id,
    scopeId: tombstone.scope_id,
    valueHash: tombstone.value_hash,
    targetId: tombstone.target_id ?? null,
    reason: tombstone.reason,
    signedBy: tombstone.signed_by,
    createdAt: tombstone.created_at,
    seq: tombstone.seq,
  });

  let forgetAuditEntryProof: ForgetAuditEntryProof | undefined;
  if (auditEntry) {
    const auditCanonicalPayload = canonicalize({
      seq: auditEntry.seq,
      scopeId: auditEntry.scope_id,
      entryType: auditEntry.entry_type,
      targetId: auditEntry.target_id ?? null,
      payloadHash: auditEntry.payload_hash,
      prevHash: auditEntry.prev_hash,
      signedBy: auditEntry.signed_by,
      createdAt: auditEntry.created_at,
    });
    const auditSigner = gateway.getPrincipal(auditEntry.signed_by);
    forgetAuditEntryProof = {
      seq: auditEntry.seq,
      prevHash: auditEntry.prev_hash,
      entryHash: auditEntry.entry_hash,
      action: auditEntry.entry_type,
      targetId: auditEntry.target_id ?? null,
      scopeId: auditEntry.scope_id,
      timestamp: auditEntry.created_at,
      principalId: auditEntry.signed_by,
      payloadHash: auditEntry.payload_hash,
      signature: auditEntry.signature,
      signerPublicKeyHex: auditSigner
        ? ed25519PublicKeyHexFromPem(auditSigner.publicKeyPem) ?? ""
        : "",
      canonicalPayload: auditCanonicalPayload,
    };
  }

  const cryptographicProofs: DeletionCryptographicProofs = {
    tombstone: {
      canonicalPayload: tombstoneCanonicalPayload,
      payloadHash: sha256Hex(tombstoneCanonicalPayload),
      signature: tombstone.signature,
      signerPrincipalId: tombstone.signed_by,
      signerPublicKeyHex: tombstoneSignerPublicKeyHex,
    },
    ...(forgetAuditEntryProof ? { forgetAuditEntry: forgetAuditEntryProof } : {}),
    shredScope: {
      shredScope,
      encryptionKeysRemaining,
      undecryptableVerified,
      replicaLimitationsNote: DELETION_CERT_REPLICA_LIMITATIONS_NOTE,
    },
  };

  const payload: DeletionCertificatePayload = {
    schemaVersion: DELETION_CERT_SCHEMA_VERSION,
    issuedAt: options.issuedAt ?? engine.now(),
    issuerPrincipalId: issuer.principalId,
    issuerPublicKeyPem: issuer.publicKeyPem,
    scopeId: tombstone.scope_id,
    tombstoneId: tombstone.id,
    valueHash: tombstone.value_hash,
    ...(tombstone.target_id ? { targetId: tombstone.target_id } : {}),
    reason: sanitizeReason(tombstone.reason),
    tombstoneCreatedAt: tombstone.created_at,
    tombstoneSignature: tombstone.signature,
    tombstoneSignedBy: tombstone.signed_by,
    cryptoShredded,
    ...(auditEntry
      ? {
          auditEntrySeq: auditEntry.seq,
          auditEntryHash: auditEntry.entry_hash,
          auditPrevHash: auditEntry.prev_hash,
        }
      : {}),
    auditChainVerified,
    cryptographicProofs,
  };

  const payloadHash = sha256Hex(canonicalize(payload));
  return {
    ...payload,
    certificateId: deletionCertificateIdFor(payloadHash),
    payloadHash,
    signature: signPayload(payloadHash, issuer.privateKeyPem),
  };
}

const KNOWN_FIELDS: ReadonlySet<string> = new Set([
  "schemaVersion",
  "certificateId",
  "issuedAt",
  "issuerPrincipalId",
  "issuerPublicKeyPem",
  "scopeId",
  "tombstoneId",
  "valueHash",
  "targetId",
  "reason",
  "tombstoneCreatedAt",
  "tombstoneSignature",
  "tombstoneSignedBy",
  "cryptoShredded",
  "auditEntrySeq",
  "auditEntryHash",
  "auditPrevHash",
  "auditChainVerified",
  "cryptographicProofs",
  "payloadHash",
  "signature",
]);

const PROOF_FIELDS: ReadonlySet<string> = new Set([
  "tombstone",
  "forgetAuditEntry",
  "shredScope",
]);
const TOMBSTONE_PROOF_FIELDS: ReadonlySet<string> = new Set([
  "canonicalPayload",
  "payloadHash",
  "signature",
  "signerPrincipalId",
  "signerPublicKeyHex",
]);
const AUDIT_PROOF_FIELDS: ReadonlySet<string> = new Set([
  "seq",
  "prevHash",
  "entryHash",
  "action",
  "targetId",
  "scopeId",
  "timestamp",
  "principalId",
  "payloadHash",
  "signature",
  "signerPublicKeyHex",
  "canonicalPayload",
]);
const SHRED_PROOF_FIELDS: ReadonlySet<string> = new Set([
  "shredScope",
  "encryptionKeysRemaining",
  "undecryptableVerified",
  "replicaLimitationsNote",
]);
const SHRED_SCOPES: ReadonlySet<string> = new Set([
  "evidence_shredded",
  "belief_only_retracted",
  "tombstone_only",
  "unshredded",
]);

const HEX64 = /^[0-9a-f]{64}$/;
const HEX_SIGNATURE = /^[0-9a-f]+$/;
const CERT_ID = /^dcert_[0-9a-f]{16}$/;
/** Fields that must stay identifier-shaped (no embedded plaintext blob). */
const IDENTIFIER_FIELDS = [
  "scopeId",
  "tombstoneId",
  "issuerPrincipalId",
  "tombstoneSignedBy",
  "reason",
] as const;

function hasControlChars(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type DeletionProofLevel = "issuer_signature_only" | "full_cryptographic_bundle";

export type DeletionCertErrorCode =
  | "CERT_NOT_OBJECT"
  | "SCHEMA_VERSION_MISMATCH"
  | "UNEXPECTED_FIELD"
  | "IDENTIFIER_INVALID"
  | "FIELD_INVALID"
  | "VALUE_HASH_INVALID"
  | "PAYLOAD_NOT_CANONICAL"
  | "PAYLOAD_HASH_MISMATCH"
  | "CERTIFICATE_ID_INVALID"
  | "CERTIFICATE_ID_MISMATCH"
  | "ISSUER_PUBLIC_KEY_MISMATCH"
  | "ISSUER_PUBLIC_KEY_INVALID"
  | "CERTIFICATE_SIGNATURE_INVALID"
  | "CRYPTO_PROOFS_INVALID"
  | "PROOF_UNEXPECTED_FIELD"
  | "TOMBSTONE_PROOF_INVALID"
  | "TOMBSTONE_PAYLOAD_HASH_MISMATCH"
  | "TOMBSTONE_CANONICAL_PAYLOAD_INVALID"
  | "TOMBSTONE_KEY_INVALID"
  | "TOMBSTONE_SIGNATURE_INVALID"
  | "TOMBSTONE_BINDING_MISMATCH"
  | "AUDIT_ENTRY_PROOF_MISSING"
  | "AUDIT_ENTRY_PROOF_INVALID"
  | "AUDIT_ENTRY_ACTION_INVALID"
  | "AUDIT_ENTRY_HASH_MISMATCH"
  | "AUDIT_ENTRY_CANONICAL_MISMATCH"
  | "AUDIT_ENTRY_KEY_INVALID"
  | "AUDIT_ENTRY_SIGNATURE_INVALID"
  | "AUDIT_BINDING_MISMATCH"
  | "SHRED_ATTESTATION_INVALID"
  | "SHRED_ATTESTATION_INCONSISTENT";

export interface DeletionCertificateVerificationError {
  code: DeletionCertErrorCode;
  message: string;
}

export interface DeletionCertificateChecks {
  envelopeValid: boolean;
  certificateSignatureValid: boolean;
  tombstoneSignatureValid: boolean;
  auditEntryHashValid: boolean;
  auditEntrySignatureValid: boolean;
  bindingConsistent: boolean;
  cryptoShredAttested: boolean;
}

export interface DeletionCertificateVerification {
  ok: boolean;
  proofLevel: DeletionProofLevel;
  checks: DeletionCertificateChecks;
  errors: DeletionCertificateVerificationError[];
  warnings: string[];
}

export interface VerifyDeletionCertificateOptions {
  /** Raw 32-byte Ed25519 issuer public key (64 hex chars), pinned out of band. */
  expectedIssuerPublicKeyHex?: string;
  /** PEM issuer public key pinned out of band. */
  expectedIssuerPublicKeyPem?: string;
  /** Alias for `expectedIssuerPublicKeyPem` (matches the legacy wrapper arg). */
  expectedPublicKeyPem?: string;
}

/**
 * Pure offline verification of a deletion certificate.
 *
 * Zero database access: every check runs against the certificate object alone
 * using SHA-256 and Ed25519 primitives. When the certificate carries
 * `cryptographicProofs`, the embedded tombstone signature and the `forget`
 * audit entry's canonical hash/signature are independently re-verified and
 * cross-bound to the certificate's claimed fields.
 *
 * Legacy certificates without `cryptographicProofs` still verify at
 * `proofLevel: "issuer_signature_only"` and carry a warning that only the
 * issuer envelope was checked.
 */
export function verifyDeletionCertificateOffline(
  cert: SignedDeletionCertificate,
  options?: VerifyDeletionCertificateOptions | string,
): DeletionCertificateVerification {
  const errors: DeletionCertificateVerificationError[] = [];
  const warnings: string[] = [];
  const checks: DeletionCertificateChecks = {
    envelopeValid: false,
    certificateSignatureValid: false,
    tombstoneSignatureValid: false,
    auditEntryHashValid: false,
    auditEntrySignatureValid: false,
    bindingConsistent: false,
    cryptoShredAttested: false,
  };
  const fail = (code: DeletionCertErrorCode, message: string): void => {
    errors.push({ code, message });
  };

  const opts: VerifyDeletionCertificateOptions =
    typeof options === "string"
      ? { expectedPublicKeyPem: options }
      : options && typeof options === "object"
        ? options
        : {};

  if (!cert || typeof cert !== "object" || Array.isArray(cert)) {
    fail("CERT_NOT_OBJECT", "certificate is not an object");
    return {
      ok: false,
      proofLevel: "issuer_signature_only",
      checks,
      errors,
      warnings,
    };
  }

  let envelopeOk = true;
  const envFail = (code: DeletionCertErrorCode, message: string): void => {
    envelopeOk = false;
    fail(code, message);
  };

  if (cert.schemaVersion !== DELETION_CERT_SCHEMA_VERSION) {
    envFail(
      "SCHEMA_VERSION_MISMATCH",
      `schemaVersion mismatch: expected ${DELETION_CERT_SCHEMA_VERSION}, got ${String(cert.schemaVersion)}`,
    );
  }

  // Zero plaintext leakage, structurally: a certificate carries exactly the
  // schema fields. Any extra field is where deleted text could hide.
  for (const key of Object.keys(cert as unknown as Record<string, unknown>)) {
    if (!KNOWN_FIELDS.has(key)) {
      envFail(
        "UNEXPECTED_FIELD",
        `unexpected field "${key}": the certificate schema carries no free-form payload`,
      );
    }
  }

  for (const field of IDENTIFIER_FIELDS) {
    const value = cert[field];
    if (typeof value !== "string" || value.length === 0) {
      envFail("IDENTIFIER_INVALID", `${field} is missing`);
      continue;
    }
    if (hasControlChars(value)) {
      envFail("IDENTIFIER_INVALID", `${field} contains control characters`);
    }
  }

  if (!Number.isFinite(cert.issuedAt)) {
    envFail("FIELD_INVALID", "issuedAt is not a finite number");
  }
  if (!Number.isFinite(cert.tombstoneCreatedAt)) {
    envFail("FIELD_INVALID", "tombstoneCreatedAt is not a finite number");
  }
  if (typeof cert.cryptoShredded !== "boolean") {
    envFail("FIELD_INVALID", "cryptoShredded is not a boolean");
  }
  if (typeof cert.auditChainVerified !== "boolean") {
    envFail("FIELD_INVALID", "auditChainVerified is not a boolean");
  }
  if (typeof cert.issuerPublicKeyPem !== "string" || cert.issuerPublicKeyPem.length === 0) {
    envFail("FIELD_INVALID", "issuerPublicKeyPem is missing");
  }
  if (typeof cert.tombstoneSignature !== "string" || cert.tombstoneSignature.length === 0) {
    envFail("FIELD_INVALID", "tombstoneSignature is missing");
  }
  if (typeof cert.targetId !== "string" || cert.targetId.length === 0) {
    if (cert.targetId !== undefined) {
      envFail("FIELD_INVALID", "targetId is not a non-empty string");
    }
  }
  if (cert.auditEntrySeq !== undefined && !Number.isFinite(cert.auditEntrySeq)) {
    envFail("FIELD_INVALID", "auditEntrySeq is not a finite number");
  }
  if (cert.auditEntryHash !== undefined && !HEX64.test(String(cert.auditEntryHash))) {
    envFail("FIELD_INVALID", "auditEntryHash is not a SHA-256 hex digest");
  }
  if (cert.auditPrevHash !== undefined && !HEX64.test(String(cert.auditPrevHash))) {
    envFail("FIELD_INVALID", "auditPrevHash is not a SHA-256 hex digest");
  }
  // The value key is the normalized SHA-256 hash — plaintext would not fit.
  if (typeof cert.valueHash !== "string" || !HEX64.test(cert.valueHash)) {
    envFail("VALUE_HASH_INVALID", "valueHash is not a normalized SHA-256 hex digest");
  }

  // Recompute the canonical payload hash: any edited field breaks this even if
  // the attacker kept the old signature. `canonicalize` rejects non-finite
  // numbers, so a hostile `Infinity` / `NaN` must become an issue, never a throw.
  let expectedPayloadHash: string | undefined;
  try {
    expectedPayloadHash = sha256Hex(canonicalize(deletionCertificatePayload(cert)));
  } catch {
    fail(
      "PAYLOAD_NOT_CANONICAL",
      "payload is not canonical JSON: a numeric field is non-finite or invalid",
    );
  }

  let certificateSignatureOk = true;
  if (expectedPayloadHash !== undefined && cert.payloadHash !== expectedPayloadHash) {
    certificateSignatureOk = false;
    fail(
      "PAYLOAD_HASH_MISMATCH",
      "payloadHash mismatch: certificate fields were modified after signing",
    );
  }

  // The id must be the first 16 hex chars of the *declared* payload hash; the
  // declared hash itself is checked against the recomputed one just above.
  const idBasis =
    typeof cert.payloadHash === "string" ? cert.payloadHash : (expectedPayloadHash ?? "");
  if (typeof cert.certificateId !== "string" || !CERT_ID.test(cert.certificateId)) {
    certificateSignatureOk = false;
    fail("CERTIFICATE_ID_INVALID", "certificateId has the wrong shape");
  } else if (cert.certificateId !== deletionCertificateIdFor(idBasis)) {
    certificateSignatureOk = false;
    fail("CERTIFICATE_ID_MISMATCH", "certificateId does not match the payload hash");
  }

  // Key pinning: an auditor supplies the expected issuer key out of band.
  let verifyPem: string | undefined =
    typeof cert.issuerPublicKeyPem === "string" && cert.issuerPublicKeyPem.length > 0
      ? cert.issuerPublicKeyPem
      : undefined;
  const expectedPem =
    typeof opts.expectedIssuerPublicKeyPem === "string" && opts.expectedIssuerPublicKeyPem.length > 0
      ? opts.expectedIssuerPublicKeyPem
      : typeof opts.expectedPublicKeyPem === "string" && opts.expectedPublicKeyPem.length > 0
        ? opts.expectedPublicKeyPem
        : undefined;
  if (expectedPem !== undefined) {
    if (expectedPem !== cert.issuerPublicKeyPem) {
      certificateSignatureOk = false;
      fail(
        "ISSUER_PUBLIC_KEY_MISMATCH",
        "issuer public key mismatch: certificate was not signed by the expected key",
      );
    }
    verifyPem = expectedPem;
  }
  if (
    typeof opts.expectedIssuerPublicKeyHex === "string" &&
    opts.expectedIssuerPublicKeyHex.length > 0
  ) {
    const expectedHex = opts.expectedIssuerPublicKeyHex.toLowerCase();
    const certifiedHex =
      typeof cert.issuerPublicKeyPem === "string" && cert.issuerPublicKeyPem.length > 0
        ? ed25519PublicKeyHexFromPem(cert.issuerPublicKeyPem)
        : undefined;
    if (!certifiedHex) {
      certificateSignatureOk = false;
      fail("ISSUER_PUBLIC_KEY_INVALID", "issuerPublicKeyPem is not a valid Ed25519 SPKI PEM");
    } else if (certifiedHex !== expectedHex) {
      certificateSignatureOk = false;
      fail(
        "ISSUER_PUBLIC_KEY_MISMATCH",
        "issuer public key mismatch: certificate was not signed by the expected key",
      );
    }
  }

  if (typeof cert.signature !== "string" || !HEX_SIGNATURE.test(cert.signature)) {
    certificateSignatureOk = false;
    fail("CERTIFICATE_SIGNATURE_INVALID", "signature is not a hex string");
  } else if (typeof verifyPem !== "string" || verifyPem.length === 0) {
    certificateSignatureOk = false;
    fail("CERTIFICATE_SIGNATURE_INVALID", "no public key available to verify the signature");
  } else if (
    typeof cert.payloadHash !== "string" ||
    !verifySignature(cert.payloadHash, cert.signature, verifyPem)
  ) {
    certificateSignatureOk = false;
    fail("CERTIFICATE_SIGNATURE_INVALID", "signature invalid for the certificate payload hash");
  }

  checks.envelopeValid = envelopeOk;
  checks.certificateSignatureValid = certificateSignatureOk && envelopeOk;

  const rawProofs = (cert as unknown as Record<string, unknown>)["cryptographicProofs"];
  const hasProofs = rawProofs !== undefined;
  const proofLevel: DeletionProofLevel = hasProofs
    ? "full_cryptographic_bundle"
    : "issuer_signature_only";

  let tombstoneSignatureOk = false;
  let auditHashOk = false;
  let auditSignatureOk = false;
  let bindingOk = false;
  let cryptoShredAttested = false;

  if (!hasProofs) {
    warnings.push(
      "certificate has no cryptographicProofs bundle: only the issuer signature and payload hash " +
        "were verified (proofLevel=issuer_signature_only); the tombstone signature, forget audit " +
        "entry hash/signature and shred attestation were not cryptographically checked",
    );
  } else if (!isPlainRecord(rawProofs)) {
    fail("CRYPTO_PROOFS_INVALID", "cryptographicProofs is not an object");
  } else {
    for (const key of Object.keys(rawProofs)) {
      if (!PROOF_FIELDS.has(key)) {
        fail(
          "PROOF_UNEXPECTED_FIELD",
          `unexpected field "cryptographicProofs.${key}": the proof bundle carries no free-form payload`,
        );
      }
    }

    // ---- tombstone signature proof ----
    const tpRaw = rawProofs["tombstone"];
    let tombstoneBindingOk = true;
    if (!isPlainRecord(tpRaw)) {
      fail("TOMBSTONE_PROOF_INVALID", "cryptographicProofs.tombstone is missing or not an object");
      tombstoneBindingOk = false;
    } else {
      for (const key of Object.keys(tpRaw)) {
        if (!TOMBSTONE_PROOF_FIELDS.has(key)) {
          fail(
            "PROOF_UNEXPECTED_FIELD",
            `unexpected field "cryptographicProofs.tombstone.${key}"`,
          );
        }
      }
      const canonicalPayload =
        typeof tpRaw["canonicalPayload"] === "string" ? tpRaw["canonicalPayload"] : undefined;
      const payloadHash =
        typeof tpRaw["payloadHash"] === "string" ? tpRaw["payloadHash"] : undefined;
      const signature = typeof tpRaw["signature"] === "string" ? tpRaw["signature"] : undefined;
      const signerPrincipalId =
        typeof tpRaw["signerPrincipalId"] === "string" ? tpRaw["signerPrincipalId"] : undefined;
      const signerPublicKeyHex =
        typeof tpRaw["signerPublicKeyHex"] === "string" ? tpRaw["signerPublicKeyHex"] : undefined;
      const shapeOk =
        canonicalPayload !== undefined &&
        canonicalPayload.length > 0 &&
        payloadHash !== undefined &&
        HEX64.test(payloadHash) &&
        signature !== undefined &&
        signature.length > 0 &&
        HEX_SIGNATURE.test(signature) &&
        signerPrincipalId !== undefined &&
        signerPrincipalId.length > 0 &&
        signerPublicKeyHex !== undefined &&
        HEX64.test(signerPublicKeyHex);
      if (
        !shapeOk ||
        canonicalPayload === undefined ||
        payloadHash === undefined ||
        signature === undefined ||
        signerPrincipalId === undefined ||
        signerPublicKeyHex === undefined
      ) {
        fail("TOMBSTONE_PROOF_INVALID", "cryptographicProofs.tombstone is malformed");
        tombstoneBindingOk = false;
      } else {
        const payloadHashOk = sha256Hex(canonicalPayload) === payloadHash;
        if (!payloadHashOk) {
          fail(
            "TOMBSTONE_PAYLOAD_HASH_MISMATCH",
            "tombstone proof payloadHash does not match sha256(canonicalPayload)",
          );
        }
        let signatureOk = false;
        const signerPem = pemFromEd25519PublicKeyHex(signerPublicKeyHex);
        if (!signerPem) {
          fail(
            "TOMBSTONE_KEY_INVALID",
            "tombstone proof signerPublicKeyHex is not a valid 32-byte Ed25519 public key",
          );
        } else if (verifySignature(canonicalPayload, signature, signerPem)) {
          signatureOk = true;
        } else {
          fail(
            "TOMBSTONE_SIGNATURE_INVALID",
            "tombstone proof Ed25519 signature is invalid for its canonical payload",
          );
        }
        if (
          typeof cert.tombstoneSignature === "string" &&
          cert.tombstoneSignature.length > 0 &&
          signature !== cert.tombstoneSignature
        ) {
          tombstoneBindingOk = false;
          fail(
            "TOMBSTONE_BINDING_MISMATCH",
            "tombstone proof signature does not match certificate tombstoneSignature",
          );
        }

        let parsedBody: Record<string, unknown> | undefined;
        try {
          const parsed: unknown = JSON.parse(canonicalPayload);
          if (!isPlainRecord(parsed)) {
            fail(
              "TOMBSTONE_CANONICAL_PAYLOAD_INVALID",
              "tombstone canonicalPayload is not a JSON object",
            );
          } else if (canonicalize(parsed) !== canonicalPayload) {
            fail(
              "TOMBSTONE_CANONICAL_PAYLOAD_INVALID",
              "tombstone canonicalPayload is not canonical JSON",
            );
          } else {
            parsedBody = parsed;
          }
        } catch {
          fail(
            "TOMBSTONE_CANONICAL_PAYLOAD_INVALID",
            "tombstone canonicalPayload is not valid JSON",
          );
        }

        if (!parsedBody) {
          tombstoneBindingOk = false;
        } else {
          const bindFail = (message: string): void => {
            tombstoneBindingOk = false;
            fail("TOMBSTONE_BINDING_MISMATCH", message);
          };
          if (parsedBody["id"] !== cert.tombstoneId) {
            bindFail(
              `tombstone proof id "${String(parsedBody["id"])}" does not match certificate tombstoneId "${cert.tombstoneId}"`,
            );
          }
          if (parsedBody["scopeId"] !== cert.scopeId) {
            bindFail(
              `tombstone proof scopeId "${String(parsedBody["scopeId"])}" does not match certificate scopeId "${cert.scopeId}"`,
            );
          }
          if (parsedBody["valueHash"] !== cert.valueHash) {
            bindFail("tombstone proof valueHash does not match certificate valueHash");
          }
          const proofTarget = parsedBody["targetId"] ?? null;
          const certTarget = cert.targetId ?? null;
          if (proofTarget !== certTarget) {
            bindFail(
              `tombstone proof targetId "${String(proofTarget)}" does not match certificate targetId "${String(certTarget)}"`,
            );
          }
          if (parsedBody["signedBy"] !== cert.tombstoneSignedBy) {
            bindFail("tombstone proof signedBy does not match certificate tombstoneSignedBy");
          }
          if (signerPrincipalId !== cert.tombstoneSignedBy) {
            bindFail("tombstone proof signerPrincipalId does not match certificate tombstoneSignedBy");
          }
          if (parsedBody["createdAt"] !== cert.tombstoneCreatedAt) {
            bindFail("tombstone proof createdAt does not match certificate tombstoneCreatedAt");
          }
          if (parsedBody["seq"] !== undefined && !Number.isFinite(parsedBody["seq"])) {
            bindFail("tombstone proof seq is not a finite number");
          }
        }
        tombstoneSignatureOk = payloadHashOk && signatureOk;
      }
    }

    // ---- forget audit entry proof ----
    const hasAuditClaim =
      cert.auditEntrySeq !== undefined ||
      cert.auditEntryHash !== undefined ||
      cert.auditPrevHash !== undefined;
    let auditBindingOk = true;
    const apRaw = rawProofs["forgetAuditEntry"];
    if (apRaw === undefined) {
      if (hasAuditClaim) {
        fail(
          "AUDIT_ENTRY_PROOF_MISSING",
          "certificate claims a forget audit entry but cryptographicProofs.forgetAuditEntry is missing",
        );
        auditBindingOk = false;
      } else {
        auditHashOk = true;
        auditSignatureOk = true;
      }
    } else if (!isPlainRecord(apRaw)) {
      fail(
        "AUDIT_ENTRY_PROOF_INVALID",
        "cryptographicProofs.forgetAuditEntry is not an object",
      );
      auditBindingOk = false;
    } else {
      for (const key of Object.keys(apRaw)) {
        if (!AUDIT_PROOF_FIELDS.has(key)) {
          fail(
            "PROOF_UNEXPECTED_FIELD",
            `unexpected field "cryptographicProofs.forgetAuditEntry.${key}"`,
          );
        }
      }
      const seq = typeof apRaw["seq"] === "number" && Number.isFinite(apRaw["seq"]) ? apRaw["seq"] : undefined;
      const prevHash = typeof apRaw["prevHash"] === "string" ? apRaw["prevHash"] : undefined;
      const entryHash = typeof apRaw["entryHash"] === "string" ? apRaw["entryHash"] : undefined;
      const action = typeof apRaw["action"] === "string" ? apRaw["action"] : undefined;
      const targetIdRaw = apRaw["targetId"];
      const targetId =
        targetIdRaw === null
          ? null
          : typeof targetIdRaw === "string" && targetIdRaw.length > 0
            ? targetIdRaw
            : undefined;
      const scopeId = typeof apRaw["scopeId"] === "string" ? apRaw["scopeId"] : undefined;
      const timestamp =
        typeof apRaw["timestamp"] === "number" && Number.isFinite(apRaw["timestamp"])
          ? apRaw["timestamp"]
          : undefined;
      const principalId =
        typeof apRaw["principalId"] === "string" ? apRaw["principalId"] : undefined;
      const auditPayloadHash =
        typeof apRaw["payloadHash"] === "string" ? apRaw["payloadHash"] : undefined;
      const signature = typeof apRaw["signature"] === "string" ? apRaw["signature"] : undefined;
      const signerPublicKeyHex =
        typeof apRaw["signerPublicKeyHex"] === "string" ? apRaw["signerPublicKeyHex"] : undefined;
      const canonicalPayload =
        typeof apRaw["canonicalPayload"] === "string" ? apRaw["canonicalPayload"] : undefined;

      const shapeOk =
        seq !== undefined &&
        prevHash !== undefined &&
        HEX64.test(prevHash) &&
        entryHash !== undefined &&
        HEX64.test(entryHash) &&
        action !== undefined &&
        action.length > 0 &&
        targetId !== undefined &&
        scopeId !== undefined &&
        scopeId.length > 0 &&
        timestamp !== undefined &&
        principalId !== undefined &&
        principalId.length > 0 &&
        auditPayloadHash !== undefined &&
        HEX64.test(auditPayloadHash) &&
        signature !== undefined &&
        signature.length > 0 &&
        HEX_SIGNATURE.test(signature) &&
        signerPublicKeyHex !== undefined &&
        HEX64.test(signerPublicKeyHex) &&
        canonicalPayload !== undefined &&
        canonicalPayload.length > 0;
      if (
        !shapeOk ||
        seq === undefined ||
        prevHash === undefined ||
        entryHash === undefined ||
        action === undefined ||
        targetId === undefined ||
        scopeId === undefined ||
        timestamp === undefined ||
        principalId === undefined ||
        auditPayloadHash === undefined ||
        signature === undefined ||
        signerPublicKeyHex === undefined ||
        canonicalPayload === undefined
      ) {
        fail(
          "AUDIT_ENTRY_PROOF_INVALID",
          "cryptographicProofs.forgetAuditEntry is malformed",
        );
        auditBindingOk = false;
      } else {
        if (action !== "forget") {
          fail(
            "AUDIT_ENTRY_ACTION_INVALID",
            `forget audit entry proof action must be "forget", got "${action}"`,
          );
        }
        const entryHashOk = sha256Hex(canonicalPayload) === entryHash;
        if (!entryHashOk) {
          fail(
            "AUDIT_ENTRY_HASH_MISMATCH",
            "forget audit entry proof entryHash does not match sha256(canonicalPayload)",
          );
        }

        let parsedBody: Record<string, unknown> | undefined;
        let canonicalFieldsMatch = false;
        try {
          const parsed: unknown = JSON.parse(canonicalPayload);
          if (!isPlainRecord(parsed)) {
            fail(
              "AUDIT_ENTRY_CANONICAL_MISMATCH",
              "forget audit entry canonicalPayload is not a JSON object",
            );
          } else if (canonicalize(parsed) !== canonicalPayload) {
            fail(
              "AUDIT_ENTRY_CANONICAL_MISMATCH",
              "forget audit entry canonicalPayload is not canonical JSON",
            );
          } else {
            parsedBody = parsed;
            const proofTarget = targetId ?? null;
            canonicalFieldsMatch =
              parsedBody["seq"] === seq &&
              parsedBody["scopeId"] === scopeId &&
              parsedBody["entryType"] === action &&
              (parsedBody["targetId"] ?? null) === proofTarget &&
              parsedBody["payloadHash"] === auditPayloadHash &&
              parsedBody["prevHash"] === prevHash &&
              parsedBody["signedBy"] === principalId &&
              parsedBody["createdAt"] === timestamp;
            if (!canonicalFieldsMatch) {
              fail(
                "AUDIT_ENTRY_CANONICAL_MISMATCH",
                "forget audit entry proof fields do not match its canonical payload",
              );
            }
          }
        } catch {
          fail(
            "AUDIT_ENTRY_CANONICAL_MISMATCH",
            "forget audit entry canonicalPayload is not valid JSON",
          );
        }

        let signatureOk = false;
        const signerPem = pemFromEd25519PublicKeyHex(signerPublicKeyHex);
        if (!signerPem) {
          fail(
            "AUDIT_ENTRY_KEY_INVALID",
            "forget audit entry proof signerPublicKeyHex is not a valid 32-byte Ed25519 public key",
          );
        } else if (verifySignature(entryHash, signature, signerPem)) {
          signatureOk = true;
        } else {
          fail(
            "AUDIT_ENTRY_SIGNATURE_INVALID",
            "forget audit entry proof Ed25519 signature is invalid for entryHash",
          );
        }

        auditHashOk = entryHashOk && canonicalFieldsMatch;
        auditSignatureOk = signatureOk;

        const auditBindFail = (message: string): void => {
          auditBindingOk = false;
          fail("AUDIT_BINDING_MISMATCH", message);
        };
        if (scopeId !== cert.scopeId) {
          auditBindFail(
            `forget audit entry proof scopeId "${scopeId}" does not match certificate scopeId "${cert.scopeId}"`,
          );
        }
        const proofTarget = targetId ?? null;
        const certTarget = cert.targetId ?? null;
        if (proofTarget !== certTarget) {
          auditBindFail(
            `forget audit entry proof targetId "${String(proofTarget)}" does not match certificate targetId "${String(certTarget)}"`,
          );
        }
        if (!hasAuditClaim) {
          auditBindFail("forget audit entry proof is present but certificate claims no audit entry");
        } else {
          if (cert.auditEntrySeq !== seq) {
            auditBindFail("forget audit entry proof seq does not match certificate auditEntrySeq");
          }
          if (cert.auditEntryHash !== entryHash) {
            auditBindFail(
              "forget audit entry proof entryHash does not match certificate auditEntryHash",
            );
          }
          if (cert.auditPrevHash !== prevHash) {
            auditBindFail(
              "forget audit entry proof prevHash does not match certificate auditPrevHash",
            );
          }
        }
      }
    }

    // ---- shred-scope attestation ----
    const spRaw = rawProofs["shredScope"];
    if (!isPlainRecord(spRaw)) {
      fail(
        "SHRED_ATTESTATION_INVALID",
        "cryptographicProofs.shredScope is missing or not an object",
      );
    } else {
      for (const key of Object.keys(spRaw)) {
        if (!SHRED_PROOF_FIELDS.has(key)) {
          fail(
            "PROOF_UNEXPECTED_FIELD",
            `unexpected field "cryptographicProofs.shredScope.${key}"`,
          );
        }
      }
      const shredScopeVal =
        typeof spRaw["shredScope"] === "string" ? spRaw["shredScope"] : undefined;
      const keysRemainingRaw = spRaw["encryptionKeysRemaining"];
      const encryptionKeysRemaining =
        typeof keysRemainingRaw === "number" &&
        Number.isInteger(keysRemainingRaw) &&
        keysRemainingRaw >= 0
          ? keysRemainingRaw
          : undefined;
      const undecryptableVerifiedRaw = spRaw["undecryptableVerified"];
      const undecryptableVerified =
        typeof undecryptableVerifiedRaw === "boolean" ? undecryptableVerifiedRaw : undefined;
      const noteRaw = spRaw["replicaLimitationsNote"];
      const replicaLimitationsNote =
        typeof noteRaw === "string" && noteRaw.trim().length > 0 ? noteRaw : undefined;
      const shapeOk =
        shredScopeVal !== undefined &&
        SHRED_SCOPES.has(shredScopeVal) &&
        encryptionKeysRemaining !== undefined &&
        undecryptableVerified !== undefined &&
        replicaLimitationsNote !== undefined;
      if (
        !shapeOk ||
        shredScopeVal === undefined ||
        encryptionKeysRemaining === undefined ||
        undecryptableVerified === undefined ||
        replicaLimitationsNote === undefined
      ) {
        fail(
          "SHRED_ATTESTATION_INVALID",
          "cryptographicProofs.shredScope is malformed or has an unknown shredScope",
        );
      } else {
        let consistent = true;
        const inconsistent = (message: string): void => {
          consistent = false;
          fail("SHRED_ATTESTATION_INCONSISTENT", message);
        };
        if (shredScopeVal === "evidence_shredded") {
          if (cert.cryptoShredded !== true) {
            inconsistent("evidence_shredded attestation requires certificate cryptoShredded to be true");
          }
          if (encryptionKeysRemaining !== 0) {
            inconsistent("evidence_shredded attestation requires encryptionKeysRemaining to be 0");
          }
          if (undecryptableVerified !== true) {
            inconsistent("evidence_shredded attestation requires undecryptableVerified to be true");
          }
        } else {
          if (cert.cryptoShredded !== false) {
            inconsistent(
              `${shredScopeVal} attestation requires certificate cryptoShredded to be false`,
            );
          }
          if (shredScopeVal === "unshredded" && undecryptableVerified === true) {
            inconsistent("unshredded attestation cannot claim undecryptableVerified true");
          }
        }
        cryptoShredAttested = consistent;
      }
    }

    bindingOk = tombstoneBindingOk && auditBindingOk;
  }

  checks.tombstoneSignatureValid = tombstoneSignatureOk;
  checks.auditEntryHashValid = auditHashOk;
  checks.auditEntrySignatureValid = auditSignatureOk;
  checks.bindingConsistent = bindingOk;
  checks.cryptoShredAttested = cryptoShredAttested;

  return {
    ok: errors.length === 0,
    proofLevel,
    checks,
    errors,
    warnings,
  };
}

/**
 * Backwards-compatible offline verification wrapper.
 *
 * Zero database access: every check runs against the certificate object alone.
 * `expectedPublicKeyPem` pins the issuer key out of band (the auditor's copy);
 * when supplied, a certificate signed by any other key is rejected.
 */
export function verifyDeletionCertificate(
  cert: SignedDeletionCertificate,
  expectedPublicKeyPem?: string,
): { valid: boolean; issues: string[] } {
  const result = verifyDeletionCertificateOffline(
    cert,
    expectedPublicKeyPem !== undefined && expectedPublicKeyPem.length > 0
      ? { expectedPublicKeyPem }
      : undefined,
  );
  return {
    valid: result.ok,
    issues: result.errors.map((error) => `${error.code}: ${error.message}`),
  };
}

function formatTimestamp(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  return new Date(value).toISOString();
}

/** One Markdown table cell: no raw newlines (they end the row), pipes escaped. */
function markdownCell(value: string): string {
  return String(value ?? "")
    .replace(/\r\n|\r|\n/g, "<br>")
    .replace(/\|/g, "\\|");
}

/**
 * Auditor-ready Markdown receipt. Content-free: every value printed here is an
 * id, a hash, a signature, a boolean, a timestamp or the operator's reason.
 */
export function renderDeletionCertificateMarkdown(cert: SignedDeletionCertificate): string {
  const verification = verifyDeletionCertificateOffline(cert);
  const issues = verification.errors.map((error) => `${error.code}: ${error.message}`);
  const lines: string[] = [];
  lines.push("# Deletion Certificate");
  lines.push("");
  lines.push(
    verification.ok
      ? "**Status:** self-verifying (signature and payload hash check out offline)."
      : `**Status:** INVALID — ${issues.join("; ")}`,
  );
  lines.push("");
  lines.push(`- **Certificate:** \`${cert.certificateId}\``);
  lines.push(`- **Schema:** \`${cert.schemaVersion}\``);
  lines.push(`- **Proof level:** \`${verification.proofLevel}\``);
  lines.push(`- **Issued at:** ${formatTimestamp(cert.issuedAt)} (${cert.issuedAt})`);
  lines.push(`- **Scope:** \`${cert.scopeId}\``);
  lines.push(`- **Issuer:** \`${cert.issuerPrincipalId}\``);
  lines.push("");
  lines.push("## Deleted value");
  lines.push("");
  lines.push("| Field | Value |");
  lines.push("| --- | --- |");
  lines.push(`| Tombstone | \`${markdownCell(cert.tombstoneId)}\` |`);
  lines.push(`| Value hash (SHA-256, normalized) | \`${markdownCell(cert.valueHash)}\` |`);
  if (cert.targetId) lines.push(`| Target | \`${markdownCell(cert.targetId)}\` |`);
  lines.push(`| Tombstone created at | ${formatTimestamp(cert.tombstoneCreatedAt)} (${cert.tombstoneCreatedAt}) |`);
  lines.push(`| Reason | ${markdownCell(cert.reason)} |`);
  lines.push(
    `| Crypto-shredded (payload wiped, key destroyed) | ${cert.cryptoShredded ? "yes" : "no"} |`,
  );
  if (cert.cryptographicProofs) {
    lines.push(`| Shred scope | \`${cert.cryptographicProofs.shredScope.shredScope}\` |`);
    lines.push(
      `| Encryption keys remaining | ${cert.cryptographicProofs.shredScope.encryptionKeysRemaining} |`,
    );
    lines.push(
      `| Undecryptable verified offline | ${cert.cryptographicProofs.shredScope.undecryptableVerified ? "yes" : "no"} |`,
    );
  }
  lines.push("");
  lines.push("The value itself is not part of this receipt: only its normalized hash is.");
  lines.push("");
  lines.push("## Tombstone signature");
  lines.push("");
  lines.push(`- **Signed by:** \`${cert.tombstoneSignedBy}\``);
  lines.push(`- **Signature:** \`${cert.tombstoneSignature}\``);
  lines.push(
    `- **Verified offline against embedded canonical payload:** ${verification.checks.tombstoneSignatureValid ? "yes" : "no"}`,
  );
  lines.push("");
  lines.push("## Audit chain");
  lines.push("");
  if (
    cert.auditEntrySeq === undefined ||
    cert.auditEntryHash === undefined ||
    cert.auditPrevHash === undefined
  ) {
    lines.push("No matching `forget` audit entry was recorded for this tombstone.");
  } else {
    lines.push(`- **Forget entry seq:** ${cert.auditEntrySeq}`);
    lines.push(`- **Entry hash:** \`${cert.auditEntryHash}\``);
    lines.push(`- **Previous hash:** \`${cert.auditPrevHash}\``);
    lines.push(
      `- **Chain verified at issue time:** ${cert.auditChainVerified ? "yes" : "no"}`,
    );
    lines.push(
      `- **Entry hash verified offline:** ${verification.checks.auditEntryHashValid ? "yes" : "no"}`,
    );
    lines.push(
      `- **Entry signature verified offline:** ${verification.checks.auditEntrySignatureValid ? "yes" : "no"}`,
    );
  }
  lines.push("");
  if (cert.cryptographicProofs) {
    lines.push("## Cryptographic proofs");
    lines.push("");
    lines.push(
      `- **Binding consistent:** ${verification.checks.bindingConsistent ? "yes" : "no"}`,
    );
    lines.push(
      `- **Crypto-shred attested:** ${verification.checks.cryptoShredAttested ? "yes" : "no"}`,
    );
    lines.push(`- **Replica limitations:** ${markdownCell(cert.cryptographicProofs.shredScope.replicaLimitationsNote)}`);
    lines.push("");
  }
  lines.push("## Certificate signature");
  lines.push("");
  lines.push(`- **Payload hash (SHA-256):** \`${cert.payloadHash}\``);
  lines.push(`- **Ed25519 signature:** \`${cert.signature}\``);
  lines.push(`- **Issuer public key:**`);
  lines.push("");
  lines.push("```pem");
  lines.push(cert.issuerPublicKeyPem.trim());
  lines.push("```");
  lines.push("");
  lines.push("Verify offline: recompute the canonical payload from these fields and");
  lines.push("check the Ed25519 signature against the issuer public key.");
  lines.push("");
  return lines.join("\n");
}
