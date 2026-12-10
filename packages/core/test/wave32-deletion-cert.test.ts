/**
 * Wave 32 Slice 32F-3 — standalone signed deletion certificates.
 *
 * Pinned here:
 *  1. `forget({ cryptoShred: true })` → a certificate that reports
 *     `cryptoShredded: true`, a verified audit chain and the matching `forget`
 *     audit entry, while carrying ZERO deleted plaintext (JSON *and* Markdown).
 *  2. Verification is pure/offline: the certificate still verifies after the
 *     engine's tombstone, audit and evidence rows are deleted.
 *  3. ANY tampered field (reason, valueHash, cryptoShredded, scopeId,
 *     issuedAt) or a wrong issuer public key invalidates the certificate.
 *  4. An unknown tombstone id throws `CortexError` with code `not_found`.
 */

import { describe, expect, test } from "bun:test";

import { CortexEngine } from "../src/engine.ts";
import { generateKeypair, normalizeValueKey } from "../src/crypto.ts";
import { CortexError, type PrincipalKeypair } from "../src/types.ts";
import {
  DELETION_CERT_SCHEMA_VERSION,
  issueDeletionCertificate,
  renderDeletionCertificateMarkdown,
  verifyDeletionCertificate,
  type SignedDeletionCertificate,
} from "../src/deletion-cert.ts";

const NOW = 1_700_000_000_000;
const SCOPE = "scope:w32f-deletion-cert";

// Module-level secrets so every assertion reuses the exact deleted plaintext.
const SECRET = "SECRET-PLAINTEXT-7f5a1c: Renate Hütter prefers invoice address Hauptstraße 9";
const REASON = "GDPR Art. 17 erasure request";

interface Fixture {
  engine: CortexEngine;
  human: PrincipalKeypair;
  auditor: PrincipalKeypair;
  scopeId: string;
}

function setup(): Fixture {
  const engine = new CortexEngine({ now: () => NOW });
  const human = generateKeypair("human:w32f-deletion-cert", "human");
  const auditor = generateKeypair("curator:w32f-auditor", "curator");
  engine.registerPrincipal(human);
  engine.registerPrincipal(auditor);
  const scope = engine.createScope(
    { id: SCOPE, name: "wave32f deletion certificates", kind: "team" },
    human,
  );
  return { engine, human, auditor, scopeId: scope.id };
}

/** Records a secret evidence row and forgets it, returning the tombstone id. */
async function recordAndForget(
  fixture: Fixture,
  options: { recordCryptoShred?: boolean; forgetCryptoShred?: boolean } = {},
): Promise<{ evidenceId: string; tombstoneId: string }> {
  const { engine, human, scopeId } = fixture;
  const record = await engine.recordEvidence(
    {
      scopeId,
      content: SECRET,
      sourceClass: "email",
      ...(options.recordCryptoShred !== undefined
        ? { cryptoShred: options.recordCryptoShred }
        : {}),
    },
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

function tamper(
  cert: SignedDeletionCertificate,
  patch: Partial<SignedDeletionCertificate>,
): SignedDeletionCertificate {
  return { ...cert, ...patch };
}

describe("issueDeletionCertificate", () => {
  test("issues a content-free certificate after a crypto-shredding forget", async () => {
    const fixture = setup();
    const { evidenceId, tombstoneId } = await recordAndForget(fixture);
    const { engine, human, scopeId } = fixture;

    // The forget really destroyed the payload and retracted the row.
    const evidence = engine.getEvidence(evidenceId);
    expect(evidence?.content).toBeNull();
    expect(evidence?.status).toBe("retracted");

    const cert = issueDeletionCertificate(engine, human, { tombstoneId });

    expect(cert.schemaVersion).toBe(DELETION_CERT_SCHEMA_VERSION);
    expect(cert.certificateId).toMatch(/^dcert_[0-9a-f]{16}$/);
    expect(cert.scopeId).toBe(scopeId);
    expect(cert.tombstoneId).toBe(tombstoneId);
    expect(cert.targetId).toBe(evidenceId);
    expect(cert.reason).toBe(REASON);
    expect(cert.cryptoShredded).toBe(true);
    expect(cert.auditChainVerified).toBe(true);
    expect(cert.auditEntrySeq).toBeDefined();
    expect(cert.auditEntryHash).toMatch(/^[0-9a-f]{64}$/);
    expect(cert.auditPrevHash).toMatch(/^[0-9a-f]{64}$/);
    expect(cert.tombstoneSignedBy).toBe(human.principalId);
    expect(cert.issuerPrincipalId).toBe(human.principalId);
    expect(cert.tombstoneCreatedAt).toBe(NOW);
    expect(cert.valueHash).toBe(normalizeValueKey(SECRET));
    expect(cert.valueHash).toMatch(/^[0-9a-f]{64}$/);
    expect(cert.payloadHash).toMatch(/^[0-9a-f]{64}$/);
    expect(cert.signature).toMatch(/^[0-9a-f]+$/);
    // certificateId is derived from the signed payload hash.
    expect(cert.certificateId).toBe(`dcert_${cert.payloadHash.slice(0, 16)}`);

    // ZERO deleted plaintext anywhere in the structured certificate.
    const json = JSON.stringify(cert);
    expect(json).not.toContain(SECRET);
    expect(json).not.toContain("Renate Hütter");
    expect(json).not.toContain("Hauptstraße");
    expect(json).not.toContain("SECRET-PLAINTEXT-7f5a1c");

    const markdown = renderDeletionCertificateMarkdown(cert);
    expect(markdown).not.toContain(SECRET);
    expect(markdown).not.toContain("Renate Hütter");
    expect(markdown).not.toContain("Hauptstraße");
    expect(markdown).not.toContain("SECRET-PLAINTEXT-7f5a1c");
    expect(markdown).toContain("# Deletion Certificate");
    expect(markdown).toContain(cert.certificateId);
    expect(markdown).toContain(cert.tombstoneId);
    expect(markdown).toContain(cert.valueHash);
    expect(markdown).toContain(cert.payloadHash);
    expect(markdown).toContain(cert.signature);
    expect(markdown).toContain("Crypto-shredded");

    const verification = verifyDeletionCertificate(cert);
    expect(verification.issues).toEqual([]);
    expect(verification.valid).toBe(true);
  });

  test("reports cryptoShredded: false when the payload was retained", async () => {
    const fixture = setup();
    const { evidenceId, tombstoneId } = await recordAndForget(fixture, {
      recordCryptoShred: false,
      forgetCryptoShred: false,
    });
    const { engine, human } = fixture;

    expect(engine.getEvidence(evidenceId)?.content).toBe(SECRET);

    const cert = issueDeletionCertificate(engine, human, { tombstoneId });
    expect(cert.cryptoShredded).toBe(false);
    expect(cert.auditChainVerified).toBe(true);
    expect(verifyDeletionCertificate(cert).valid).toBe(true);
  });

  test("regression: retracted but still-decryptable evidence is NOT crypto-shredded", async () => {
    // Recorded with the default `cryptoShred: true`: `evidence.content` is NULL
    // while ciphertext + key live in `encryption_keys`. Forgetting WITHOUT
    // crypto-shredding retracts the row but keeps the key, so the plaintext is
    // still recoverable and the certificate must say `cryptoShredded: false`.
    const fixture = setup();
    const { evidenceId, tombstoneId } = await recordAndForget(fixture, {
      forgetCryptoShred: false,
    });
    const { engine, human } = fixture;

    const row = engine.db
      .prepare("SELECT status, content FROM evidence WHERE id = ?")
      .get<{ status: string; content: string | null }>(evidenceId);
    expect(row?.status).toBe("retracted");
    expect(row?.content).toBeNull();
    const keys = engine.db
      .prepare("SELECT COUNT(*) AS n FROM encryption_keys WHERE evidence_id = ?")
      .get<{ n: number }>(evidenceId);
    expect(Number(keys?.n ?? 0)).toBe(1);
    // The plaintext is STILL readable through the retained key.
    expect(engine.getEvidence(evidenceId)?.content).toBe(SECRET);

    const cert = issueDeletionCertificate(engine, human, { tombstoneId });
    expect(cert.cryptoShredded).toBe(false);
    expect(verifyDeletionCertificate(cert).valid).toBe(true);
  });

  test("reports cryptoShredded: true only once the key row is destroyed", async () => {
    const fixture = setup();
    const { evidenceId, tombstoneId } = await recordAndForget(fixture, {
      forgetCryptoShred: true,
    });
    const { engine, human } = fixture;

    const keys = engine.db
      .prepare("SELECT COUNT(*) AS n FROM encryption_keys WHERE evidence_id = ?")
      .get<{ n: number }>(evidenceId);
    expect(Number(keys?.n ?? 0)).toBe(0);
    expect(engine.getEvidence(evidenceId)?.content).toBeNull();

    const cert = issueDeletionCertificate(engine, human, { tombstoneId });
    expect(cert.cryptoShredded).toBe(true);
    expect(verifyDeletionCertificate(cert).valid).toBe(true);
  });

  test("honours an explicit issuedAt and defaults to the engine clock otherwise", async () => {
    const fixture = setup();
    const { tombstoneId } = await recordAndForget(fixture);
    const { engine, human } = fixture;

    expect(issueDeletionCertificate(engine, human, { tombstoneId }).issuedAt).toBe(NOW);
    expect(
      issueDeletionCertificate(engine, human, { tombstoneId, issuedAt: NOW + 5_000 }).issuedAt,
    ).toBe(NOW + 5_000);
  });

  test("sanitizes control characters in the reason so the certificate self-verifies", async () => {
    const fixture = setup();
    const { engine, human, scopeId } = fixture;
    const record = await engine.recordEvidence(
      { scopeId, content: SECRET, sourceClass: "email" },
      human,
    );
    const result = engine.forget(
      { evidenceId: record.id, reason: "line1\nline2\u0000\u001f end" },
      human,
    );
    const tombstoneId = result.tombstoneIds[0];
    if (!tombstoneId) throw new Error("forget did not write a tombstone");

    const cert = issueDeletionCertificate(engine, human, { tombstoneId });
    expect(cert.reason).toBe("line1 line2 end");
    expect(verifyDeletionCertificate(cert).issues).toEqual([]);
    expect(verifyDeletionCertificate(cert).valid).toBe(true);

    // A hostile certificate's newlines and pipes must not break the table row.
    const hostile = tamper(cert, { reason: "line1\nline2|pipe" });
    const markdown = renderDeletionCertificateMarkdown(hostile);
    const reasonRow = markdown.split("\n").find((line) => line.startsWith("| Reason |"));
    expect(reasonRow).toBe("| Reason | line1<br>line2\\|pipe |");
  });

  test("defaults a blank reason to a truthful placeholder", async () => {
    const fixture = setup();
    const { engine, human, scopeId } = fixture;
    const record = await engine.recordEvidence(
      { scopeId, content: SECRET, sourceClass: "email" },
      human,
    );
    const result = engine.forget({ evidenceId: record.id, reason: " \u0001\t " }, human);
    const tombstoneId = result.tombstoneIds[0];
    if (!tombstoneId) throw new Error("forget did not write a tombstone");

    const cert = issueDeletionCertificate(engine, human, { tombstoneId });
    expect(cert.reason).toBe("retracted");
    expect(verifyDeletionCertificate(cert).valid).toBe(true);
  });

  test("throws CortexError not_found for a missing tombstone", () => {
    const { engine, human } = setup();
    let thrown: unknown;
    try {
      issueDeletionCertificate(engine, human, { tombstoneId: "ts_does_not_exist" });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(CortexError);
    expect((thrown as CortexError).code).toBe("not_found");
    expect((thrown as CortexError).message).toContain("ts_does_not_exist");
  });
});

describe("verifyDeletionCertificate — offline, pure verification", () => {
  test("verifies with zero database access after every governed row is deleted", async () => {
    const fixture = setup();
    const { tombstoneId } = await recordAndForget(fixture);
    const { engine, human } = fixture;
    const cert = issueDeletionCertificate(engine, human, { tombstoneId });

    // Prove the verifier never reads the store: destroy the source rows.
    engine.db.exec("DELETE FROM tombstones; DELETE FROM audit_log; DELETE FROM evidence;");
    expect(
      engine.db.prepare("SELECT COUNT(*) AS n FROM tombstones").get<{ n: number }>()?.n,
    ).toBe(0);

    // A detached JSON round-trip is all a third party receives.
    const detached = JSON.parse(JSON.stringify(cert)) as SignedDeletionCertificate;
    const verification = verifyDeletionCertificate(detached);
    expect(verification).toEqual({ valid: true, issues: [] });
    expect(renderDeletionCertificateMarkdown(detached)).toContain("self-verifying");
  });

  test("accepts the issuer key pinned out of band", async () => {
    const fixture = setup();
    const { tombstoneId } = await recordAndForget(fixture);
    const { engine, human } = fixture;
    const cert = issueDeletionCertificate(engine, human, { tombstoneId });

    expect(verifyDeletionCertificate(cert, human.publicKeyPem).valid).toBe(true);
  });

  test("rejects a certificate presented under a different public key", async () => {
    const fixture = setup();
    const { tombstoneId } = await recordAndForget(fixture);
    const { engine, human, auditor } = fixture;
    const cert = issueDeletionCertificate(engine, human, { tombstoneId });

    const verification = verifyDeletionCertificate(cert, auditor.publicKeyPem);
    expect(verification.valid).toBe(false);
    expect(verification.issues.join(" ")).toContain("issuer public key mismatch");
    expect(verification.issues.join(" ")).toContain("signature invalid");
  });

  test("fails on ANY tampered semantic field", async () => {
    const fixture = setup();
    const { tombstoneId } = await recordAndForget(fixture);
    const { engine, human } = fixture;
    const cert = issueDeletionCertificate(engine, human, { tombstoneId });
    expect(verifyDeletionCertificate(cert).valid).toBe(true);

    const tampered: SignedDeletionCertificate[] = [
      tamper(cert, { reason: "routine cleanup" }),
      tamper(cert, { valueHash: normalizeValueKey("some other value") }),
      tamper(cert, { cryptoShredded: false }),
      tamper(cert, { scopeId: "scope:somewhere-else" }),
      tamper(cert, { issuedAt: cert.issuedAt + 1 }),
      tamper(cert, { tombstoneId: "ts_other" }),
      tamper(cert, { certificateId: "dcert_0123456789abcdef" }),
      tamper(cert, { tombstoneCreatedAt: cert.tombstoneCreatedAt + 1 }),
      tamper(cert, { tombstoneSignature: "ab".repeat(32) }),
      tamper(cert, { tombstoneSignedBy: "human:someone-else" }),
      tamper(cert, { auditEntryHash: "a".repeat(64) }),
      tamper(cert, { auditPrevHash: "b".repeat(64) }),
      tamper(cert, { issuerPrincipalId: "human:someone-else" }),
      tamper(cert, { issuerPublicKeyPem: fixture.auditor.publicKeyPem }),
      tamper(cert, { auditEntrySeq: (cert.auditEntrySeq ?? 0) + 1 }),
      tamper(cert, { auditChainVerified: false }),
      tamper(cert, { targetId: "ev_other" }),
    ];
    for (const bad of tampered) {
      const verification = verifyDeletionCertificate(bad);
      expect(verification.valid).toBe(false);
      expect(verification.issues.length).toBeGreaterThan(0);
    }
  });

  test("returns issues, never a throw, for hostile non-finite numbers", async () => {
    const fixture = setup();
    const { tombstoneId } = await recordAndForget(fixture);
    const { engine, human } = fixture;
    const cert = issueDeletionCertificate(engine, human, { tombstoneId });

    const hostile: SignedDeletionCertificate[] = [
      tamper(cert, { issuedAt: Infinity }),
      tamper(cert, { issuedAt: NaN }),
      tamper(cert, { tombstoneCreatedAt: Infinity }),
      tamper(cert, { tombstoneCreatedAt: NaN }),
      tamper(cert, { auditEntrySeq: Infinity }),
    ];
    for (const bad of hostile) {
      const verification = verifyDeletionCertificate(bad);
      expect(verification.valid).toBe(false);
      expect(verification.issues.length).toBeGreaterThan(0);
    }
    // Rendering a hostile certificate must not throw either.
    expect(() => renderDeletionCertificateMarkdown(hostile[0] as SignedDeletionCertificate)).not.toThrow();
  });

  test("fails when a field is re-signed under a hash that no longer matches", async () => {
    const fixture = setup();
    const { tombstoneId } = await recordAndForget(fixture);
    const { engine, human } = fixture;
    const cert = issueDeletionCertificate(engine, human, { tombstoneId });

    // Editing the payload hash alone leaves the signature over the old hash.
    const badHash = tamper(cert, { payloadHash: "f".repeat(64) });
    const verification = verifyDeletionCertificate(badHash);
    expect(verification.valid).toBe(false);
    expect(verification.issues.join(" ")).toContain("payloadHash mismatch");
    expect(verification.issues.join(" ")).toContain("certificateId does not match");
  });

  test("flags smuggled plaintext fields and a wrong schema version", async () => {
    const fixture = setup();
    const { tombstoneId } = await recordAndForget(fixture);
    const { engine, human } = fixture;
    const cert = issueDeletionCertificate(engine, human, { tombstoneId });

    const smuggled = {
      ...cert,
      content: SECRET,
    } as unknown as SignedDeletionCertificate;
    const leaked = verifyDeletionCertificate(smuggled);
    expect(leaked.valid).toBe(false);
    expect(leaked.issues.join(" ")).toContain("unexpected field");

    const wrongSchema = {
      ...cert,
      schemaVersion: "cortex/deletion-certificate@2",
    } as unknown as SignedDeletionCertificate;
    const badSchema = verifyDeletionCertificate(wrongSchema);
    expect(badSchema.valid).toBe(false);
    expect(badSchema.issues.join(" ")).toContain("schemaVersion mismatch");
  });

  test("fails when valueHash is replaced by raw plaintext", async () => {
    const fixture = setup();
    const { tombstoneId } = await recordAndForget(fixture);
    const { engine, human } = fixture;
    const cert = issueDeletionCertificate(engine, human, { tombstoneId });

    const plaintextHash = tamper(cert, { valueHash: SECRET });
    const verification = verifyDeletionCertificate(plaintextHash);
    expect(verification.valid).toBe(false);
    expect(verification.issues.join(" ")).toContain("valueHash is not a normalized SHA-256");

    const markdown = renderDeletionCertificateMarkdown(plaintextHash);
    // The tampered value is visible, but the receipt flags itself invalid.
    expect(markdown).toContain("INVALID");
  });
});
