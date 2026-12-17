/**
 * Wave 47 Group E-18 — offline deletion-certificate assurance.
 *
 * Pins the strengthened verifier contract:
 *  1. A freshly issued certificate carries additive, content-free
 *     `cryptographicProofs` (tombstone signature preimage, forget audit entry
 *     canonical preimage/hash/signature, shred-scope attestation) and verifies
 *     offline with zero DB access at `proofLevel: "full_cryptographic_bundle"`
 *     with all seven checks passing.
 *  2. Every single mutation — tombstone signature, tombstone scope/target,
 *     audit entry hash, audit entry signature, audit target binding, cert
 *     payload, shred attestation or a wrong pinned issuer key — fails closed
 *     with an exact diagnostic error code.
 *  3. Real crypto-shredding proof: raw SQL confirms `encryption_keys` is empty,
 *     evidence content is wiped/undecryptable, and the certificate attests
 *     `evidence_shredded`; belief-only retractions report
 *     `belief_only_retracted` honestly, and retained keys report `unshredded`.
 *  4. Legacy certificates without `cryptographicProofs` still verify cleanly
 *     at `proofLevel: "issuer_signature_only"` with a warning.
 */

import { describe, expect, test } from "bun:test";

import { CortexEngine } from "../src/engine.ts";
import { canonicalize, generateKeypair, normalizeValueKey, sha256Hex, signPayload } from "../src/crypto.ts";
import type { PrincipalKeypair } from "../src/types.ts";
import {
  DELETION_CERT_REPLICA_LIMITATIONS_NOTE,
  deletionCertificateIdFor,
  deletionCertificatePayload,
  ed25519PublicKeyHexFromPem,
  issueDeletionCertificate,
  verifyDeletionCertificate,
  verifyDeletionCertificateOffline,
  type DeletionCertificatePayload,
  type DeletionCryptographicProofs,
  type SignedDeletionCertificate,
} from "../src/deletion-cert.ts";

const NOW = 1_700_000_000_000;
const SCOPE = "scope:w47-deletion-cert-assurance";
const SECRET = "SECRET-PLAINTEXT-a18f: Renate Hütter, Hauptstraße 9, invoice 4711";
const REASON = "GDPR Art. 17 erasure request";

interface Fixture {
  engine: CortexEngine;
  human: PrincipalKeypair;
  auditor: PrincipalKeypair;
  scopeId: string;
}

function setup(): Fixture {
  const engine = new CortexEngine({ now: () => NOW });
  const human = generateKeypair("human:w47-a18", "human");
  const auditor = generateKeypair("curator:w47-a18-auditor", "curator");
  engine.registerPrincipal(human);
  engine.registerPrincipal(auditor);
  const scope = engine.createScope(
    { id: SCOPE, name: "wave47 deletion cert assurance", kind: "team" },
    human,
  );
  return { engine, human, auditor, scopeId: scope.id };
}

async function recordAndForgetEvidence(
  fixture: Fixture,
  options: { forgetCryptoShred?: boolean } = {},
): Promise<{ evidenceId: string; tombstoneId: string }> {
  const { engine, human, scopeId } = fixture;
  const record = await engine.recordEvidence(
    { scopeId, content: SECRET, sourceClass: "email", cryptoShred: true },
    human,
  );
  const result = engine.forget(
    {
      evidenceId: record.id,
      reason: REASON,
      ...(options.forgetCryptoShred !== undefined
        ? { cryptoShred: options.forgetCryptoShred }
        : {}),
    },
    human,
  );
  const tombstoneId = result.tombstoneIds[0];
  if (!tombstoneId) throw new Error("forget did not write a tombstone");
  return { evidenceId: record.id, tombstoneId };
}

function signCertificatePayload(
  fields: DeletionCertificatePayload,
  issuer: PrincipalKeypair,
): SignedDeletionCertificate {
  const payloadHash = sha256Hex(canonicalize(fields));
  return {
    ...fields,
    certificateId: deletionCertificateIdFor(payloadHash),
    payloadHash,
    signature: signPayload(payloadHash, issuer.privateKeyPem),
  };
}

/** Clone, mutate the proofs bundle and re-sign the certificate envelope. */
function reissueWithMutatedProofs(
  cert: SignedDeletionCertificate,
  issuer: PrincipalKeypair,
  mutate: (proofs: DeletionCryptographicProofs) => void,
): SignedDeletionCertificate {
  const clone = JSON.parse(JSON.stringify(cert)) as SignedDeletionCertificate;
  if (!clone.cryptographicProofs) throw new Error("test certificate has no proofs");
  mutate(clone.cryptographicProofs);
  const fields = deletionCertificatePayload(clone);
  return signCertificatePayload(fields, issuer);
}

function flipHex(hex: string): string {
  const first = hex[0] === "0" ? "1" : "0";
  return `${first}${hex.slice(1)}`;
}

function errorCodes(result: ReturnType<typeof verifyDeletionCertificateOffline>): string[] {
  return result.errors.map((error) => error.code);
}

describe("offline deletion certificate cryptographic bundle", () => {
  test("full offline verification succeeds with zero DB access and all 7 checks", async () => {
    const fixture = setup();
    const { evidenceId, tombstoneId } = await recordAndForgetEvidence(fixture);
    const { engine, human } = fixture;
    const cert = issueDeletionCertificate(engine, human, { tombstoneId });

    expect(cert.targetId).toBe(evidenceId);
    expect(cert.cryptographicProofs).toBeDefined();
    expect(cert.cryptographicProofs?.tombstone.signerPublicKeyHex).toMatch(/^[0-9a-f]{64}$/);
    expect(cert.cryptographicProofs?.tombstone.signerPrincipalId).toBe(human.principalId);
    expect(cert.cryptographicProofs?.forgetAuditEntry?.action).toBe("forget");
    expect(cert.cryptographicProofs?.forgetAuditEntry?.targetId).toBe(evidenceId);
    expect(cert.cryptographicProofs?.shredScope.shredScope).toBe("evidence_shredded");
    expect(cert.cryptographicProofs?.shredScope.encryptionKeysRemaining).toBe(0);
    expect(cert.cryptographicProofs?.shredScope.undecryptableVerified).toBe(true);
    expect(cert.cryptographicProofs?.shredScope.replicaLimitationsNote).toBe(
      DELETION_CERT_REPLICA_LIMITATIONS_NOTE,
    );

    // Content-free: neither plaintext nor secret fragments appear anywhere.
    const json = JSON.stringify(cert);
    expect(json).not.toContain(SECRET);
    expect(json).not.toContain("Renate Hütter");
    expect(json).not.toContain("Hauptstraße");
    expect(json).not.toContain("SECRET-PLAINTEXT-a18f");

    // Close the store completely and verify only the detached JSON object.
    const detached = JSON.parse(json) as SignedDeletionCertificate;
    engine.close();
    const humanKeyHex = ed25519PublicKeyHexFromPem(human.publicKeyPem);
    expect(humanKeyHex).toMatch(/^[0-9a-f]{64}$/);

    const result = verifyDeletionCertificateOffline(detached, {
      expectedIssuerPublicKeyHex: humanKeyHex,
    });
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.proofLevel).toBe("full_cryptographic_bundle");
    expect(result.checks).toEqual({
      envelopeValid: true,
      certificateSignatureValid: true,
      tombstoneSignatureValid: true,
      auditEntryHashValid: true,
      auditEntrySignatureValid: true,
      bindingConsistent: true,
      cryptoShredAttested: true,
    });
    expect(verifyDeletionCertificate(detached, human.publicKeyPem)).toEqual({
      valid: true,
      issues: [],
    });
  });

  test("full bundle reports evidence_shredded only after real key destruction", async () => {
    const fixture = setup();
    const { engine, human, scopeId } = fixture;
    const record = await engine.recordEvidence(
      { scopeId, content: SECRET, sourceClass: "email", cryptoShred: true },
      human,
    );
    // Before forget: ciphertext + key row exist and the plaintext decrypts.
    const beforeKey = engine.db
      .prepare("SELECT COUNT(*) AS n FROM encryption_keys WHERE evidence_id = ?")
      .get<{ n: number }>(record.id);
    expect(Number(beforeKey?.n ?? 0)).toBe(1);
    expect(engine.getEvidence(record.id)?.content).toBe(SECRET);

    const forgotten = engine.forget(
      { evidenceId: record.id, reason: REASON, cryptoShred: true },
      human,
    );
    const tombstoneId = forgotten.tombstoneIds[0];
    if (!tombstoneId) throw new Error("forget did not write a tombstone");

    // Raw SQL: key/ciphertext row gone, plaintext column wiped.
    const keysAfter = engine.db
      .prepare("SELECT COUNT(*) AS n FROM encryption_keys WHERE evidence_id = ?")
      .get<{ n: number }>(record.id);
    expect(Number(keysAfter?.n ?? 0)).toBe(0);
    const evidenceRow = engine.db
      .prepare("SELECT status, content, media_json FROM evidence WHERE id = ?")
      .get<{ status: string; content: string | null; media_json: string | null }>(record.id);
    expect(evidenceRow?.status).toBe("retracted");
    expect(evidenceRow?.content).toBeNull();
    expect(evidenceRow?.media_json).toBeNull();
    expect(engine.getEvidence(record.id)?.content).toBeNull();

    const cert = issueDeletionCertificate(engine, human, { tombstoneId });
    expect(cert.cryptoShredded).toBe(true);
    expect(cert.cryptographicProofs?.shredScope).toEqual({
      shredScope: "evidence_shredded",
      encryptionKeysRemaining: 0,
      undecryptableVerified: true,
      replicaLimitationsNote: DELETION_CERT_REPLICA_LIMITATIONS_NOTE,
    });
    expect(cert.cryptographicProofs?.shredScope.replicaLimitationsNote).toContain("replicas");
    expect(cert.cryptographicProofs?.shredScope.replicaLimitationsNote).toContain(
      "unacknowledged offline backups",
    );

    const result = verifyDeletionCertificateOffline(cert);
    expect(result.ok).toBe(true);
    expect(result.checks.cryptoShredAttested).toBe(true);
    expect(result.errors).toEqual([]);
  });

  test("belief-only retraction reports belief_only_retracted honestly", async () => {
    const fixture = setup();
    const { engine, human, scopeId } = fixture;
    const evidence = await engine.recordEvidence(
      { scopeId, content: SECRET, sourceClass: "email", cryptoShred: true },
      human,
    );
    const belief = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "account.invoice_address",
        content: SECRET,
        derivedFrom: [evidence.id],
      },
      human,
    );
    const forgotten = engine.forget(
      { beliefId: belief.id, reason: REASON, cryptoShred: true },
      human,
    );
    const tombstoneId = forgotten.tombstoneIds[0];
    if (!tombstoneId) throw new Error("forget did not write a tombstone");

    const cert = issueDeletionCertificate(engine, human, { tombstoneId });
    expect(cert.targetId).toBe(belief.id);
    expect(cert.cryptoShredded).toBe(false);
    expect(cert.cryptographicProofs?.shredScope.shredScope).toBe("belief_only_retracted");
    expect(cert.cryptographicProofs?.shredScope.encryptionKeysRemaining).toBe(0);
    expect(cert.cryptographicProofs?.shredScope.replicaLimitationsNote).toContain("replicas");

    const result = verifyDeletionCertificateOffline(cert);
    expect(result.ok).toBe(true);
    expect(result.proofLevel).toBe("full_cryptographic_bundle");
    expect(result.checks.cryptoShredAttested).toBe(true);
    expect(result.checks.bindingConsistent).toBe(true);
    expect(result.errors).toEqual([]);
  });

  test("retained key reports unshredded with encryptionKeysRemaining=1", async () => {
    const fixture = setup();
    const { evidenceId, tombstoneId } = await recordAndForgetEvidence(fixture, {
      forgetCryptoShred: false,
    });
    const { engine, human } = fixture;
    const cert = issueDeletionCertificate(engine, human, { tombstoneId });
    expect(cert.cryptoShredded).toBe(false);
    expect(cert.cryptographicProofs?.shredScope.shredScope).toBe("unshredded");
    expect(cert.cryptographicProofs?.shredScope.encryptionKeysRemaining).toBe(1);
    expect(cert.cryptographicProofs?.shredScope.undecryptableVerified).toBe(false);
    expect(engine.getEvidence(evidenceId)?.content).toBe(SECRET);
    const result = verifyDeletionCertificateOffline(cert);
    expect(result.ok).toBe(true);
    expect(result.checks.cryptoShredAttested).toBe(true);
  });
});

describe("offline deletion certificate — negative tamper matrix", () => {
  test("mutating the certificate payload fails with PAYLOAD_HASH_MISMATCH", async () => {
    const fixture = setup();
    const { tombstoneId } = await recordAndForgetEvidence(fixture);
    const { engine, human } = fixture;
    const cert = issueDeletionCertificate(engine, human, { tombstoneId });

    for (const mutated of [
      { ...cert, reason: "routine cleanup" },
      { ...cert, cryptoShredded: false },
      { ...cert, scopeId: "scope:somewhere-else" },
      { ...cert, issuedAt: cert.issuedAt + 1 },
    ]) {
      const result = verifyDeletionCertificateOffline(mutated);
      expect(result.ok).toBe(false);
      expect(result.checks.certificateSignatureValid).toBe(false);
      expect(errorCodes(result)).toContain("PAYLOAD_HASH_MISMATCH");
    }
  });

  test("mutating the tombstone signature fails with TOMBSTONE_SIGNATURE_INVALID", async () => {
    const fixture = setup();
    const { tombstoneId } = await recordAndForgetEvidence(fixture);
    const { engine, human } = fixture;
    const cert = issueDeletionCertificate(engine, human, { tombstoneId });

    // Re-sign the certificate envelope so only the embedded tombstone proof is bad.
    const tampered = reissueWithMutatedProofs(cert, human, (proofs) => {
      proofs.tombstone.signature = flipHex(proofs.tombstone.signature);
    });
    const result = verifyDeletionCertificateOffline(tampered);
    expect(result.ok).toBe(false);
    expect(result.proofLevel).toBe("full_cryptographic_bundle");
    expect(result.checks.certificateSignatureValid).toBe(true);
    expect(result.checks.tombstoneSignatureValid).toBe(false);
    expect(errorCodes(result)).toContain("TOMBSTONE_SIGNATURE_INVALID");
  });

  test("mutating the tombstone scope or target (even re-signed) fails binding", async () => {
    const fixture = setup();
    const { tombstoneId } = await recordAndForgetEvidence(fixture);
    const { engine, human } = fixture;
    const cert = issueDeletionCertificate(engine, human, { tombstoneId });

    for (const field of ["scopeId", "targetId"] as const) {
      const tampered = reissueWithMutatedProofs(cert, human, (proofs) => {
        const body = JSON.parse(proofs.tombstone.canonicalPayload) as Record<string, unknown>;
        body[field] = field === "scopeId" ? "scope:forged-scope" : "ev_forged_target";
        const canonical = canonicalize(body);
        proofs.tombstone.canonicalPayload = canonical;
        proofs.tombstone.payloadHash = sha256Hex(canonical);
        // Re-sign the tombstone preimage with the real tombstone key, so the
        // signature itself is valid and only the cross-binding is broken.
        proofs.tombstone.signature = signPayload(canonical, human.privateKeyPem);
      });
      const result = verifyDeletionCertificateOffline(tampered);
      expect(result.ok).toBe(false);
      expect(result.checks.tombstoneSignatureValid).toBe(true);
      expect(result.checks.bindingConsistent).toBe(false);
      expect(errorCodes(result)).toContain("TOMBSTONE_BINDING_MISMATCH");
    }
  });

  test("mutating the audit entry hash fails with AUDIT_ENTRY_HASH_MISMATCH", async () => {
    const fixture = setup();
    const { tombstoneId } = await recordAndForgetEvidence(fixture);
    const { engine, human } = fixture;
    const cert = issueDeletionCertificate(engine, human, { tombstoneId });

    const tampered = reissueWithMutatedProofs(cert, human, (proofs) => {
      if (!proofs.forgetAuditEntry) throw new Error("missing audit proof");
      proofs.forgetAuditEntry.entryHash = flipHex(proofs.forgetAuditEntry.entryHash);
    });
    const result = verifyDeletionCertificateOffline(tampered);
    expect(result.ok).toBe(false);
    expect(result.checks.auditEntryHashValid).toBe(false);
    expect(errorCodes(result)).toContain("AUDIT_ENTRY_HASH_MISMATCH");
  });

  test("mutating the audit entry signature fails with AUDIT_ENTRY_SIGNATURE_INVALID", async () => {
    const fixture = setup();
    const { tombstoneId } = await recordAndForgetEvidence(fixture);
    const { engine, human } = fixture;
    const cert = issueDeletionCertificate(engine, human, { tombstoneId });

    const tampered = reissueWithMutatedProofs(cert, human, (proofs) => {
      if (!proofs.forgetAuditEntry) throw new Error("missing audit proof");
      proofs.forgetAuditEntry.signature = flipHex(proofs.forgetAuditEntry.signature);
    });
    const result = verifyDeletionCertificateOffline(tampered);
    expect(result.ok).toBe(false);
    expect(result.checks.auditEntryHashValid).toBe(true);
    expect(result.checks.auditEntrySignatureValid).toBe(false);
    expect(errorCodes(result)).toContain("AUDIT_ENTRY_SIGNATURE_INVALID");
  });

  test("mutating the audit entry target (even re-signed) fails binding", async () => {
    const fixture = setup();
    const { tombstoneId } = await recordAndForgetEvidence(fixture);
    const { engine, human } = fixture;
    const cert = issueDeletionCertificate(engine, human, { tombstoneId });

    const tampered = reissueWithMutatedProofs(cert, human, (proofs) => {
      if (!proofs.forgetAuditEntry) throw new Error("missing audit proof");
      const body = JSON.parse(proofs.forgetAuditEntry.canonicalPayload) as Record<string, unknown>;
      body["targetId"] = "ev_forged_audit_target";
      const canonical = canonicalize(body);
      proofs.forgetAuditEntry.canonicalPayload = canonical;
      proofs.forgetAuditEntry.targetId = "ev_forged_audit_target";
      proofs.forgetAuditEntry.entryHash = sha256Hex(canonical);
      proofs.forgetAuditEntry.signature = signPayload(
        proofs.forgetAuditEntry.entryHash,
        human.privateKeyPem,
      );
    });
    const result = verifyDeletionCertificateOffline(tampered);
    expect(result.ok).toBe(false);
    expect(result.checks.auditEntryHashValid).toBe(true);
    expect(result.checks.auditEntrySignatureValid).toBe(true);
    expect(result.checks.bindingConsistent).toBe(false);
    expect(errorCodes(result)).toContain("AUDIT_BINDING_MISMATCH");
  });

  test("mutating the shred attestation fails with SHRED_ATTESTATION_INCONSISTENT", async () => {
    const fixture = setup();
    const { tombstoneId } = await recordAndForgetEvidence(fixture);
    const { engine, human } = fixture;
    const cert = issueDeletionCertificate(engine, human, { tombstoneId });

    const tampered = reissueWithMutatedProofs(cert, human, (proofs) => {
      proofs.shredScope.encryptionKeysRemaining = 1;
    });
    const result = verifyDeletionCertificateOffline(tampered);
    expect(result.ok).toBe(false);
    expect(result.checks.cryptoShredAttested).toBe(false);
    expect(errorCodes(result)).toContain("SHRED_ATTESTATION_INCONSISTENT");
  });

  test("wrong pinned issuer key fails closed", async () => {
    const fixture = setup();
    const { tombstoneId } = await recordAndForgetEvidence(fixture);
    const { engine, human, auditor } = fixture;
    const cert = issueDeletionCertificate(engine, human, { tombstoneId });

    const auditorHex = ed25519PublicKeyHexFromPem(auditor.publicKeyPem);
    expect(auditorHex).toBeDefined();
    const pinnedHex = verifyDeletionCertificateOffline(cert, {
      expectedIssuerPublicKeyHex: auditorHex as string,
    });
    expect(pinnedHex.ok).toBe(false);
    expect(pinnedHex.checks.certificateSignatureValid).toBe(false);
    expect(errorCodes(pinnedHex)).toContain("ISSUER_PUBLIC_KEY_MISMATCH");

    const pinnedPem = verifyDeletionCertificateOffline(cert, {
      expectedIssuerPublicKeyPem: auditor.publicKeyPem,
    });
    expect(pinnedPem.ok).toBe(false);
    expect(errorCodes(pinnedPem)).toContain("ISSUER_PUBLIC_KEY_MISMATCH");
    expect(errorCodes(pinnedPem)).toContain("CERTIFICATE_SIGNATURE_INVALID");
  });

  test("legacy certificate without cryptographicProofs verifies at issuer_signature_only with warning", async () => {
    const fixture = setup();
    const { evidenceId, tombstoneId } = await recordAndForgetEvidence(fixture);
    const { engine, human } = fixture;
    const issued = issueDeletionCertificate(engine, human, { tombstoneId });

    // Strip the additive bundle and re-sign the legacy (v1) payload exactly as
    // a pre-Wave-47 issuer would have produced it.
    const clone = JSON.parse(JSON.stringify(issued)) as SignedDeletionCertificate;
    delete clone.cryptographicProofs;
    const legacyFields: DeletionCertificatePayload = {
      schemaVersion: clone.schemaVersion,
      issuedAt: clone.issuedAt,
      issuerPrincipalId: clone.issuerPrincipalId,
      issuerPublicKeyPem: clone.issuerPublicKeyPem,
      scopeId: clone.scopeId,
      tombstoneId: clone.tombstoneId,
      valueHash: clone.valueHash,
      ...(clone.targetId !== undefined ? { targetId: clone.targetId } : {}),
      reason: clone.reason,
      tombstoneCreatedAt: clone.tombstoneCreatedAt,
      tombstoneSignature: clone.tombstoneSignature,
      tombstoneSignedBy: clone.tombstoneSignedBy,
      cryptoShredded: clone.cryptoShredded,
      ...(clone.auditEntrySeq !== undefined ? { auditEntrySeq: clone.auditEntrySeq } : {}),
      ...(clone.auditEntryHash !== undefined ? { auditEntryHash: clone.auditEntryHash } : {}),
      ...(clone.auditPrevHash !== undefined ? { auditPrevHash: clone.auditPrevHash } : {}),
      auditChainVerified: clone.auditChainVerified,
    };
    const legacy = signCertificatePayload(legacyFields, human);

    expect("cryptographicProofs" in legacy).toBe(false);
    const result = verifyDeletionCertificateOffline(legacy);
    expect(result.ok).toBe(true);
    expect(result.proofLevel).toBe("issuer_signature_only");
    expect(result.errors).toEqual([]);
    expect(result.warnings.length).toBeGreaterThan(0);
    expect(result.warnings.join(" ")).toContain("issuer_signature_only");
    expect(result.checks.envelopeValid).toBe(true);
    expect(result.checks.certificateSignatureValid).toBe(true);
    expect(result.checks.tombstoneSignatureValid).toBe(false);
    expect(result.checks.auditEntryHashValid).toBe(false);
    expect(result.checks.bindingConsistent).toBe(false);
    expect(result.checks.cryptoShredAttested).toBe(false);

    expect(verifyDeletionCertificate(legacy)).toEqual({ valid: true, issues: [] });
    // Legacy still binds to the target id and value hash as before.
    expect(legacy.targetId).toBe(evidenceId);
    expect(legacy.valueHash).toBe(normalizeValueKey(SECRET));
  });
});
