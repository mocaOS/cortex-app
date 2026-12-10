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
 *  - `verifyDeletionCertificate()` is a pure function: zero database access,
 *    so a third party can verify an exported certificate offline.
 *  - `renderDeletionCertificateMarkdown()` renders an auditor-ready receipt.
 *
 * The certificate is content-free by construction: `valueHash` is the
 * normalized SHA-256 value key the tombstone ledger already compares on, and
 * every other field is an id, a hash, a signature, a boolean or a timestamp.
 */

import type { CortexEngine } from "./engine.ts";
import { canonicalize, sha256Hex, signPayload, verifySignature } from "./crypto.ts";
import { CortexError, type PrincipalKeypair } from "./types.ts";

export const DELETION_CERT_SCHEMA_VERSION = "cortex/deletion-certificate@1";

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
  entry_hash: string;
  prev_hash: string;
}

/**
 * Issue a signed, content-free deletion certificate for one tombstone.
 *
 * Reads the tombstone by id (throwing `CortexError("not_found", ...)` when it
 * does not exist), inspects whether the tombstoned evidence row is retracted
 * with a wiped payload, locates the matching `forget` audit entry, verifies the
 * whole audit chain, then signs the canonical payload with `issuer`.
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
  let cryptoShredded = false;
  if (tombstone.target_id) {
    const evidence = gateway.get<EvidenceShredRow>(
      "SELECT status, content FROM evidence WHERE id = ?",
      [tombstone.target_id],
    );
    if (evidence && evidence.status === "retracted" && evidence.content === null) {
      const keys = gateway.get<{ n: number | null }>(
        "SELECT COUNT(*) AS n FROM encryption_keys WHERE evidence_id = ?",
        [tombstone.target_id],
      );
      let decryptedKnown = false;
      let decrypted: string | null = null;
      try {
        decryptedKnown = true;
        decrypted = engine.getEvidence(tombstone.target_id)?.content ?? null;
      } catch {
        decryptedKnown = false;
      }
      cryptoShredded =
        Number(keys?.n ?? 0) === 0 &&
        decryptedKnown &&
        (decrypted === null || decrypted === "" || decrypted === undefined);
    }
  }

  // The `forget` audit entry that recorded this deletion, when it can be tied
  // to the tombstone's target.
  let auditEntry: ForgetAuditRow | undefined;
  if (tombstone.target_id) {
    auditEntry = gateway.get<ForgetAuditRow>(
      `SELECT seq, entry_hash, prev_hash FROM audit_log
       WHERE scope_id = ? AND entry_type = 'forget' AND target_id = ?
       ORDER BY seq DESC LIMIT 1`,
      [tombstone.scope_id, tombstone.target_id],
    );
  }

  const auditChainVerified = engine.verifyAuditChain().ok;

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
  "payloadHash",
  "signature",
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

/**
 * Pure offline verification of a deletion certificate.
 *
 * Zero database access: every check runs against the certificate object alone.
 * `expectedPublicKeyPem` pins the issuer key out of band (the auditor's copy);
 * when supplied, a certificate signed by any other key is rejected.
 */
export function verifyDeletionCertificate(
  cert: SignedDeletionCertificate,
  expectedPublicKeyPem?: string,
): { valid: boolean; issues: string[] } {
  const issues: string[] = [];
  if (!cert || typeof cert !== "object") {
    return { valid: false, issues: ["certificate is not an object"] };
  }

  if (cert.schemaVersion !== DELETION_CERT_SCHEMA_VERSION) {
    issues.push(
      `schemaVersion mismatch: expected ${DELETION_CERT_SCHEMA_VERSION}, got ${String(cert.schemaVersion)}`,
    );
  }

  // Zero plaintext leakage, structurally: a certificate carries exactly the
  // schema fields. Any extra field is where deleted text could hide.
  for (const key of Object.keys(cert as unknown as Record<string, unknown>)) {
    if (!KNOWN_FIELDS.has(key)) {
      issues.push(`unexpected field "${key}": the certificate schema carries no free-form payload`);
    }
  }

  for (const field of IDENTIFIER_FIELDS) {
    const value = cert[field];
    if (typeof value !== "string" || value.length === 0) {
      issues.push(`${field} is missing`);
      continue;
    }
    if (hasControlChars(value)) issues.push(`${field} contains control characters`);
  }

  if (!Number.isFinite(cert.issuedAt)) issues.push("issuedAt is not a finite number");
  if (!Number.isFinite(cert.tombstoneCreatedAt)) {
    issues.push("tombstoneCreatedAt is not a finite number");
  }
  if (typeof cert.cryptoShredded !== "boolean") issues.push("cryptoShredded is not a boolean");
  if (typeof cert.auditChainVerified !== "boolean") {
    issues.push("auditChainVerified is not a boolean");
  }
  if (typeof cert.issuerPublicKeyPem !== "string" || cert.issuerPublicKeyPem.length === 0) {
    issues.push("issuerPublicKeyPem is missing");
  }
  if (typeof cert.tombstoneSignature !== "string" || cert.tombstoneSignature.length === 0) {
    issues.push("tombstoneSignature is missing");
  }
  if (typeof cert.targetId !== "string" || cert.targetId.length === 0) {
    if (cert.targetId !== undefined) issues.push("targetId is not a non-empty string");
  }
  if (cert.auditEntrySeq !== undefined && !Number.isFinite(cert.auditEntrySeq)) {
    issues.push("auditEntrySeq is not a finite number");
  }
  if (cert.auditEntryHash !== undefined && !HEX64.test(String(cert.auditEntryHash))) {
    issues.push("auditEntryHash is not a SHA-256 hex digest");
  }
  if (cert.auditPrevHash !== undefined && !HEX64.test(String(cert.auditPrevHash))) {
    issues.push("auditPrevHash is not a SHA-256 hex digest");
  }

  // The value key is the normalized SHA-256 hash — plaintext would not fit.
  if (typeof cert.valueHash !== "string" || !HEX64.test(cert.valueHash)) {
    issues.push("valueHash is not a normalized SHA-256 hex digest");
  }

  // Recompute the canonical payload hash: any edited field breaks this even if
  // the attacker kept the old signature. `canonicalize` rejects non-finite
  // numbers, so a hostile `Infinity` / `NaN` must become an issue, never a throw.
  let expectedPayloadHash: string | undefined;
  try {
    expectedPayloadHash = sha256Hex(canonicalize(deletionCertificatePayload(cert)));
  } catch {
    issues.push("payload is not canonical JSON: a numeric field is non-finite or invalid");
  }
  if (expectedPayloadHash !== undefined && cert.payloadHash !== expectedPayloadHash) {
    issues.push("payloadHash mismatch: certificate fields were modified after signing");
  }

  // The id must be the first 16 hex chars of the *declared* payload hash; the
  // declared hash itself is checked against the recomputed one just above.
  const idBasis =
    typeof cert.payloadHash === "string" ? cert.payloadHash : (expectedPayloadHash ?? "");
  if (typeof cert.certificateId !== "string" || !CERT_ID.test(cert.certificateId)) {
    issues.push("certificateId has the wrong shape");
  } else if (cert.certificateId !== deletionCertificateIdFor(idBasis)) {
    issues.push("certificateId does not match the payload hash");
  }

  // Key pinning: an auditor supplies the expected issuer key out of band.
  let verifyPem = cert.issuerPublicKeyPem;
  if (typeof expectedPublicKeyPem === "string" && expectedPublicKeyPem.length > 0) {
    if (expectedPublicKeyPem !== cert.issuerPublicKeyPem) {
      issues.push("issuer public key mismatch: certificate was not signed by the expected key");
    }
    verifyPem = expectedPublicKeyPem;
  }

  if (typeof cert.signature !== "string" || !HEX_SIGNATURE.test(cert.signature)) {
    issues.push("signature is not a hex string");
  } else if (typeof verifyPem !== "string" || verifyPem.length === 0) {
    issues.push("no public key available to verify the signature");
  } else if (!verifySignature(cert.payloadHash, cert.signature, verifyPem)) {
    issues.push("signature invalid for the certificate payload hash");
  }

  return { valid: issues.length === 0, issues };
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
  const verification = verifyDeletionCertificate(cert);
  const lines: string[] = [];
  lines.push("# Deletion Certificate");
  lines.push("");
  lines.push(
    verification.valid
      ? "**Status:** self-verifying (signature and payload hash check out offline)."
      : `**Status:** INVALID — ${verification.issues.join("; ")}`,
  );
  lines.push("");
  lines.push(`- **Certificate:** \`${cert.certificateId}\``);
  lines.push(`- **Schema:** \`${cert.schemaVersion}\``);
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
  lines.push("");
  lines.push("The value itself is not part of this receipt: only its normalized hash is.");
  lines.push("");
  lines.push("## Tombstone signature");
  lines.push("");
  lines.push(`- **Signed by:** \`${cert.tombstoneSignedBy}\``);
  lines.push(`- **Signature:** \`${cert.tombstoneSignature}\``);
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
  }
  lines.push("");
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
