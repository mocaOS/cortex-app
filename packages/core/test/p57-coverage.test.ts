/**
 * Wave 57 §4 — hardened resolution ingress and cryptographic coverage tests.
 *
 * Controls prove: ordinary authoritative reads strip caller-supplied policies,
 * coverage, registers and aliases; a forged `signed: true` boolean cannot flip
 * an unknown decision to supported; Ed25519-signed snapshots verify only for
 * registered authorized principals with intact canonical payloads; stale,
 * tampered, unsigned, wrong-signer and revoked-signer proofs fail closed; and
 * explicit simulation is clearly labelled non-authoritative.
 */

import { describe, expect, test } from "bun:test";

import {
  CALLER_OVERRIDE_FIELDS,
  COVERAGE_SNAPSHOT_POLICY_SCHEMA,
  coverageSnapshotPayloadHash,
  evaluateVerifiedCoverage,
  sanitizeResolutionRequestOptions,
  signCoverageSnapshot,
  stampResolutionResult,
  verifyCoverageSnapshot,
  type CoverageRegisterState,
  type CoverageSnapshotPayload,
  type CoverageSnapshotPolicy,
  type SnapshotPrincipal,
  type VerifiedCoverageFailureReason,
  type VerifyCoverageSnapshotOptions,
} from "../src/p57-coverage.ts";
import {
  AUTHORITY_POLICY_SCHEMA,
  type ApprovalPrincipal,
  type AuthorityPolicy,
  type SignedAuditRecord,
} from "../src/p52-authority.ts";
import {
  resolveDecisionRules,
  type DecisionCoverage,
  type DecisionRulesInput,
  type SignedApprovalSeam,
} from "../src/p52-rules.ts";
import {
  DECISION_STATEMENT_SCHEMA,
  RESOLUTION_AUTHORITY_POLICY_SCHEMA,
  decisionBeliefPayloadHash,
  decisionClaimKey,
  decisionContent,
  type ResolutionAuthorityPolicy,
} from "../src/resolution-contract.ts";
import {
  canonicalize,
  generateKeypair,
  sha256Hex,
  signPayload,
} from "../src/crypto.ts";
import { RESOLUTION_SCHEMA, type Resolution } from "../src/types.ts";

// Fixed UTC instants; intervals are half-open `[from, until)`.
const T0 = Date.UTC(2026, 11, 24, 0, 0, 0);
const T1 = Date.UTC(2026, 11, 25, 0, 0, 0);
const T2 = Date.UTC(2026, 11, 26, 0, 0, 0);
const VALID_FROM = T0;
const VALID_UNTIL = T2;
const MID = T1;
const REVOKED_AT = Date.UTC(2026, 11, 24, 12, 0, 0);
const BEFORE_REVOKE = Date.UTC(2026, 11, 24, 6, 0, 0);
const AS_OF_RECORDED = Date.UTC(2026, 11, 25, 0, 5, 0);

const signer = generateKeypair("curator:p57-signer", "curator");
const otherSigner = generateKeypair("human:p57-other-signer", "human");
const revokedSigner = generateKeypair("curator:p57-revoked-signer", "curator");
const unregisteredSigner = generateKeypair("human:p57-unregistered", "human");

const snapshotPolicy: CoverageSnapshotPolicy = {
  schema: COVERAGE_SNAPSHOT_POLICY_SCHEMA,
  revision: "p57-coverage-policy@1",
  effectiveFrom: T0 - 1000,
  allowedSigners: [
    { principalId: signer.principalId, grantedAt: T0 - 1000 },
    { principalId: revokedSigner.principalId, grantedAt: T0 - 1000, revokedAt: REVOKED_AT },
  ],
  revokedSignerPrincipalIds: [],
};

const principals: SnapshotPrincipal[] = [
  {
    principalId: signer.principalId,
    publicKeyPem: signer.publicKeyPem,
    kind: signer.kind,
  },
  {
    principalId: otherSigner.principalId,
    publicKeyPem: otherSigner.publicKeyPem,
    kind: otherSigner.kind,
  },
  {
    principalId: revokedSigner.principalId,
    publicKeyPem: revokedSigner.publicKeyPem,
    kind: revokedSigner.kind,
  },
];

function basePayload(
  overrides: Partial<CoverageSnapshotPayload> = {},
): CoverageSnapshotPayload {
  return {
    scopeId: "scope:policy",
    subject: "project:alpha",
    setting: "workshop.reservation",
    registerId: "register-alpha",
    revision: "reg-7",
    coveredFrom: VALID_FROM,
    coveredUntil: VALID_UNTIL,
    recordHashes: [sha256Hex("record-a"), sha256Hex("record-b")],
    exhaustive: true,
    ...overrides,
  };
}

function verifyOpts(
  overrides: Partial<VerifyCoverageSnapshotOptions> = {},
): VerifyCoverageSnapshotOptions {
  return {
    principals,
    policy: snapshotPolicy,
    expectedRevision: "reg-7",
    expectedSubject: "project:alpha",
    expectedSetting: "workshop.reservation",
    allowedScopes: ["scope:policy"],
    asOfValid: MID,
    asOfRecorded: AS_OF_RECORDED,
    ...overrides,
  };
}

describe("ingress sanitizer — authoritative vs simulation", () => {
  test("ordinary authoritative mode strips caller policies, coverage, registers and aliases", () => {
    const forged = {
      ablation: { telemetry: false },
      projectId: "p57-project",
      allowedEvidenceIds: ["ev-1"],
      policies: [{ hostile: true }],
      coverage: { forged: true },
      registers: [{ revision: "forged" }],
      aliases: { "alias:alpha": "project:alpha" },
    };
    const sanitized = sanitizeResolutionRequestOptions(forged, { ingress: "http" });

    expect(sanitized.mode).toBe("authoritative");
    expect(sanitized.authoritative).toBe(true);
    expect(sanitized.simulation).toBe(false);
    expect(sanitized.provenance).toBe("authoritative");
    expect(sanitized.diagnostics.strippedOverrides).toEqual([
      ...CALLER_OVERRIDE_FIELDS,
    ]);
    expect(sanitized.diagnostics.simulationOverrides).toEqual([]);
    expect(sanitized.diagnostics.ingress).toBe("http");

    expect(sanitized.options.policies).toBeUndefined();
    expect(sanitized.options.coverage).toBeUndefined();
    expect(sanitized.options.registers).toBeUndefined();
    expect(sanitized.options.aliases).toBeUndefined();
    expect(sanitized.options.ablation).toEqual({ telemetry: false });
    expect(sanitized.options.projectId).toBe("p57-project");
    expect(sanitized.options.allowedEvidenceIds).toEqual(["ev-1"]);
    // Input is never mutated.
    expect(forged.coverage).toEqual({ forged: true });
    expect(forged.aliases).toEqual({ "alias:alpha": "project:alpha" });
  });

  test("whole request shape strips top-level aliases and nested option overrides", () => {
    const request = {
      subject: "project:alpha",
      setting: "workshop.reservation",
      aliases: { clone: "project:alpha" },
      projectId: "p57-project",
      options: {
        coverage: { forged: true },
        policies: [{ hostile: true }],
        aliases: { nested: "project:alpha" },
        ablation: { exactLookup: false },
      },
    };
    const sanitized = sanitizeResolutionRequestOptions(request, { ingress: "mcp" });
    expect(sanitized.diagnostics.strippedOverrides).toEqual([
      "policies",
      "coverage",
      "aliases",
    ]);
    expect(sanitized.request).toBeDefined();
    expect(sanitized.request?.aliases).toBeUndefined();
    expect(sanitized.request?.options?.policies).toBeUndefined();
    expect(sanitized.request?.options?.coverage).toBeUndefined();
    expect(sanitized.request?.options?.aliases).toBeUndefined();
    expect(sanitized.request?.options?.ablation).toEqual({ exactLookup: false });
    expect(sanitized.request?.projectId).toBe("p57-project");
    expect(sanitized.request?.subject).toBe("project:alpha");
    expect(sanitized.request?.setting).toBe("workshop.reservation");
  });

  test("only strict boolean simulation:true enables simulation; caller assumptions are retained", () => {
    const options = {
      simulation: true,
      policies: [{ simulated: true }],
      coverage: { simulated: true },
      registers: [{ revision: "sim-rev" }],
      aliases: { "alias:alpha": "project:alpha" },
      projectId: "p57-project",
    };
    const simulated = sanitizeResolutionRequestOptions(options);
    expect(simulated.mode).toBe("simulation");
    expect(simulated.simulation).toBe(true);
    expect(simulated.authoritative).toBe(false);
    expect(simulated.provenance).toBe("caller_simulation");
    expect(simulated.diagnostics.strippedOverrides).toEqual([]);
    expect(simulated.diagnostics.simulationOverrides).toEqual([
      ...CALLER_OVERRIDE_FIELDS,
    ]);
    expect(simulated.options.simulation).toBe(true);
    expect(simulated.options.policies as unknown).toEqual([{ simulated: true }]);
    expect(simulated.options.coverage as unknown).toEqual({ simulated: true });
    expect(simulated.options.registers as unknown).toEqual([{ revision: "sim-rev" }]);
    expect(simulated.options.aliases).toEqual({ "alias:alpha": "project:alpha" });

    const nonBoolean = sanitizeResolutionRequestOptions({
      simulation: "true",
      coverage: { forged: true },
    });
    expect(nonBoolean.mode).toBe("authoritative");
    expect(nonBoolean.authoritative).toBe(true);
    expect(nonBoolean.options.coverage).toBeUndefined();
    expect(nonBoolean.diagnostics.strippedOverrides).toEqual(["coverage"]);
  });

  test("simulation options can be supplied at top-level or context", () => {
    const viaRequest = sanitizeResolutionRequestOptions({
      subject: "project:alpha",
      setting: "workshop.reservation",
      simulation: true,
      aliases: { alias: "project:alpha" },
      options: { coverage: { forged: true } },
    });
    expect(viaRequest.mode).toBe("simulation");
    expect(viaRequest.authoritative).toBe(false);
    expect(viaRequest.request?.aliases).toEqual({ alias: "project:alpha" });
    expect(viaRequest.request?.options?.coverage as unknown).toEqual({ forged: true });

    const viaContext = sanitizeResolutionRequestOptions(
      { coverage: { forged: true } },
      { simulation: true },
    );
    expect(viaContext.mode).toBe("simulation");
    expect(viaContext.options.coverage as unknown).toEqual({ forged: true });
  });

  test("stamping labels authoritative and simulation results distinctly", () => {
    const baseResolution = (state: Resolution["state"]): Resolution => ({
      schema: RESOLUTION_SCHEMA,
      state,
      reason: state === "supported" ? "applicable_default" : "missing_support",
      asOfValid: MID,
      asOfRecorded: AS_OF_RECORDED,
      policyRevision: "p57-policy@1",
      basis: [],
      alternatives: [],
      missing: state === "supported" ? [] : ["decision"],
      instruction: false,
      ...(state === "supported"
        ? { conclusion: { value: "4", unit: "hours" } }
        : {}),
    });

    const simulation = sanitizeResolutionRequestOptions({
      simulation: true,
      coverage: { forged: true },
    });
    const stampedSim = stampResolutionResult(
      { status: "ok", items: [], resolution: baseResolution("supported") },
      simulation,
    );
    expect(stampedSim.authoritative).toBe(false);
    expect(stampedSim.provenance).toBe("caller_simulation");
    expect(stampedSim.mode).toBe("simulation");
    expect(stampedSim.simulation).toEqual({
      nonAuthoritative: true,
      provenance: "caller_simulation",
      callerOverrides: ["coverage"],
    });
    expect(stampedSim.resolution.authoritative).toBe(false);
    expect(stampedSim.resolution.provenance).toBe("caller_simulation");
    expect(stampedSim.diagnostics.strippedOverrides).toEqual([]);

    const viaMethod = simulation.stampResult({
      resolution: baseResolution("supported"),
    });
    expect(viaMethod.authoritative).toBe(false);
    expect(viaMethod.resolution.provenance).toBe("caller_simulation");

    const authoritative = sanitizeResolutionRequestOptions({
      coverage: { forged: true },
    });
    const stampedAuth = stampResolutionResult(
      { resolution: baseResolution("unknown") },
      authoritative,
    );
    expect(stampedAuth.authoritative).toBe(true);
    expect(stampedAuth.provenance).toBe("authoritative");
    expect(stampedAuth.mode).toBe("authoritative");
    expect(stampedAuth.diagnostics.strippedOverrides).toEqual(["coverage"]);
    expect(stampedAuth.simulation).toBeUndefined();
    expect(stampedAuth.resolution.authoritative).toBe(true);
    expect(stampedAuth.resolution.provenance).toBe("authoritative");
  });
});

describe("cryptographic signed snapshot verification", () => {
  test("canonical SHA-256 payload covers the exact coordinates and verifies Ed25519", () => {
    const payload = basePayload();
    const expectedHash = sha256Hex(
      canonicalize({
        scopeId: payload.scopeId,
        subject: payload.subject,
        setting: payload.setting,
        registerId: payload.registerId,
        revision: payload.revision,
        coveredFrom: payload.coveredFrom,
        coveredUntil: payload.coveredUntil,
        recordHashes: [...payload.recordHashes].sort(),
        exhaustive: payload.exhaustive,
      }),
    );
    expect(coverageSnapshotPayloadHash(payload)).toBe(expectedHash);

    const signed = signCoverageSnapshot(payload, signer);
    expect(signed.payloadHash).toBe(expectedHash);
    expect(signed.signerPrincipalId).toBe(signer.principalId);
    expect(signed.signature.length).toBeGreaterThan(0);
    expect(signed.signed).toBe(true);

    const verified = verifyCoverageSnapshot(signed, verifyOpts());
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.verified).toBe(true);
      expect(verified.signed).toBe(true);
      expect(verified.payloadHash).toBe(expectedHash);
      expect(verified.signerPrincipalId).toBe(signer.principalId);
      expect(verified.scopeId).toBe("scope:policy");
      expect(verified.subject).toBe("project:alpha");
      expect(verified.setting).toBe("workshop.reservation");
      expect(verified.registerId).toBe("register-alpha");
      expect(verified.revision).toBe("reg-7");
      expect(verified.exhaustive).toBe(true);
    }
  });

  test("declared signed:false is ignored when Ed25519 signature verifies; declared signed:true without signature fails", () => {
    const signed = signCoverageSnapshot(basePayload(), signer);
    const declaredFalse = { ...signed, signed: false };
    const verified = verifyCoverageSnapshot(declaredFalse, verifyOpts());
    expect(verified.ok).toBe(true);
    expect(verified.signed).toBe(true);

    const { signature: _ignored, ...withoutSignature } = signed;
    const forgedDeclarative = { ...withoutSignature, signed: true };
    const rejected = verifyCoverageSnapshot(forgedDeclarative, verifyOpts());
    expect(rejected).toEqual({
      ok: false,
      verified: false,
      signed: false,
      reason: "missing_signature",
      payloadHash: signed.payloadHash,
      signerPrincipalId: signer.principalId,
    });
  });

  test("tampered snapshot payload, rehashed payload with stale signature and corrupted signature fail closed", () => {
    const signed = signCoverageSnapshot(basePayload(), signer);

    const tampered = { ...signed, coveredUntil: VALID_UNTIL + 60_000 };
    const tamperedResult = verifyCoverageSnapshot(tampered, verifyOpts());
    expect(tamperedResult.ok).toBe(false);
    expect(tamperedResult.signed).toBe(false);
    if (!tamperedResult.ok) expect(tamperedResult.reason).toBe("payload_hash_mismatch");

    const changedPayload = basePayload({ coveredUntil: VALID_UNTIL + 60_000 });
    const rehashedButStaleSig = {
      ...tampered,
      payloadHash: coverageSnapshotPayloadHash(changedPayload),
    };
    const rehashResult = verifyCoverageSnapshot(rehashedButStaleSig, verifyOpts());
    expect(rehashResult.ok).toBe(false);
    expect(rehashResult.signed).toBe(false);
    if (!rehashResult.ok) expect(rehashResult.reason).toBe("invalid_signature");

    const corrupted = { ...signed, signature: "00ff" };
    const corruptedResult = verifyCoverageSnapshot(corrupted, verifyOpts());
    expect(corruptedResult.ok).toBe(false);
    expect(corruptedResult.signed).toBe(false);
    if (!corruptedResult.ok) expect(corruptedResult.reason).toBe("invalid_signature");
  });

  test("wrong signer (registered but unauthorized), unknown signer and key substitution fail closed", () => {
    const unauthorized = signCoverageSnapshot(basePayload(), otherSigner);
    const unauthorizedResult = verifyCoverageSnapshot(unauthorized, verifyOpts());
    expect(unauthorizedResult.ok).toBe(false);
    expect(unauthorizedResult.signed).toBe(false);
    if (!unauthorizedResult.ok) expect(unauthorizedResult.reason).toBe("unauthorized_signer");

    const unknown = signCoverageSnapshot(basePayload(), unregisteredSigner);
    const unknownResult = verifyCoverageSnapshot(unknown, verifyOpts());
    expect(unknownResult.ok).toBe(false);
    if (!unknownResult.ok) expect(unknownResult.reason).toBe("unknown_signer");

    // Claim the authorized signer id while signing with another key.
    const substituted = {
      ...unauthorized,
      signerPrincipalId: signer.principalId,
    };
    const substitutedResult = verifyCoverageSnapshot(substituted, verifyOpts());
    expect(substitutedResult.ok).toBe(false);
    if (!substitutedResult.ok) expect(substitutedResult.reason).toBe("invalid_signature");
  });

  test("revoked signer, registry-revoked principal and policy-revoked signer fail closed", () => {
    const signedByRevoked = signCoverageSnapshot(basePayload(), revokedSigner);
    const revokedResult = verifyCoverageSnapshot(signedByRevoked, verifyOpts());
    expect(revokedResult.ok).toBe(false);
    expect(revokedResult.signed).toBe(false);
    if (!revokedResult.ok) expect(revokedResult.reason).toBe("signer_revoked");

    // Before the half-open revocation instant the same signer is active.
    const beforeRevoke = verifyCoverageSnapshot(
      signedByRevoked,
      verifyOpts({ asOfValid: BEFORE_REVOKE, asOfRecorded: BEFORE_REVOKE }),
    );
    expect(beforeRevoke.ok).toBe(true);
    expect(beforeRevoke.signed).toBe(true);

    const signedByAuthorized = signCoverageSnapshot(basePayload(), signer);
    const registryRevoked = verifyCoverageSnapshot(
      signedByAuthorized,
      verifyOpts({
        principals: principals.map((entry) =>
          entry.principalId === signer.principalId
            ? { ...entry, revokedAt: REVOKED_AT }
            : entry,
        ),
      }),
    );
    expect(registryRevoked.ok).toBe(false);
    if (!registryRevoked.ok) expect(registryRevoked.reason).toBe("signer_revoked");

    const policyRevoked = verifyCoverageSnapshot(
      signedByAuthorized,
      verifyOpts({
        policy: {
          ...snapshotPolicy,
          revokedSignerPrincipalIds: [signer.principalId],
        },
      }),
    );
    expect(policyRevoked.ok).toBe(false);
    if (!policyRevoked.ok) expect(policyRevoked.reason).toBe("signer_revoked");
  });

  test("stale revision, out-of-interval read, non-exhaustive snapshot and missing expected fields fail closed", () => {
    const signed = signCoverageSnapshot(basePayload(), signer);
    const stale = verifyCoverageSnapshot(
      signed,
      verifyOpts({ expectedRevision: "reg-8" }),
    );
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.reason).toBe("stale_revision");

    const policyStale = verifyCoverageSnapshot(
      signed,
      verifyOpts({
        policy: { ...snapshotPolicy, expectedRevision: "reg-8" },
        expectedRevision: undefined,
      }),
    );
    expect(policyStale.ok).toBe(false);
    if (!policyStale.ok) expect(policyStale.reason).toBe("stale_revision");

    // Half-open: coveredFrom included, coveredUntil excluded.
    expect(
      verifyCoverageSnapshot(
        signed,
        verifyOpts({ asOfValid: VALID_FROM }),
      ).ok,
    ).toBe(true);
    const atUpperBound = verifyCoverageSnapshot(
      signed,
      verifyOpts({ asOfValid: VALID_UNTIL }),
    );
    expect(atUpperBound.ok).toBe(false);
    if (!atUpperBound.ok) expect(atUpperBound.reason).toBe("outside_covered_interval");

    const nonExhaustive = signCoverageSnapshot(
      basePayload({ exhaustive: false }),
      signer,
    );
    const nonExhaustiveResult = verifyCoverageSnapshot(nonExhaustive, verifyOpts());
    expect(nonExhaustiveResult.ok).toBe(false);
    if (!nonExhaustiveResult.ok) expect(nonExhaustiveResult.reason).toBe("not_exhaustive");

    const wrongScope = verifyCoverageSnapshot(
      signed,
      verifyOpts({ allowedScopes: ["scope:other"] }),
    );
    expect(wrongScope.ok).toBe(false);
    if (!wrongScope.ok) expect(wrongScope.reason).toBe("out_of_scope");

    const wrongSubject = verifyCoverageSnapshot(
      signed,
      verifyOpts({ expectedSubject: "project:beta" }),
    );
    expect(wrongSubject.ok).toBe(false);
    if (!wrongSubject.ok) expect(wrongSubject.reason).toBe("subject_mismatch");
  });

  test("policy's allowed signers accept a ResolutionAuthorityPolicy decision-maker list", () => {
    const authorityPolicy: ResolutionAuthorityPolicy = {
      schema: RESOLUTION_AUTHORITY_POLICY_SCHEMA,
      revision: "p57-authority@1",
      effectiveFrom: T0 - 1000,
      issuedAt: T0 - 1000,
      settings: [
        {
          setting: "workshop.reservation",
          defaultSourceScopes: ["scope:policy"],
          registerSourceScopes: ["scope:policy"],
          decisionScopes: ["scope:register"],
          decisionMakerPrincipalIds: [signer.principalId],
        },
      ],
    };
    const signed = signCoverageSnapshot(basePayload(), signer);
    const verified = verifyCoverageSnapshot(
      signed,
      verifyOpts({
        policy: authorityPolicy,
        setting: "workshop.reservation",
      }),
    );
    expect(verified.ok).toBe(true);
    expect(verified.signed).toBe(true);

    const unauthorized = signCoverageSnapshot(basePayload(), otherSigner);
    const rejected = verifyCoverageSnapshot(
      unauthorized,
      verifyOpts({
        policy: authorityPolicy,
        setting: "workshop.reservation",
      }),
    );
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.reason).toBe("unauthorized_signer");
  });
});

describe("fail-closed verified coverage evaluation", () => {
  const query = {
    subject: "project:alpha",
    setting: "workshop.reservation",
    asOfValid: MID,
    asOfRecorded: AS_OF_RECORDED,
    allowedScopes: ["scope:policy", "scope:register"],
  };

  test("a valid Ed25519-signed snapshot verifies cleanly into authoritative coverage", () => {
    const signed = signCoverageSnapshot(basePayload(), signer);
    const result = evaluateVerifiedCoverage({
      query,
      snapshot: signed,
      policy: snapshotPolicy,
      principals,
    });
    expect(result.complete).toBe(true);
    if (result.complete) {
      expect(result.authoritative).toBe(true);
      expect(result.signed).toBe(true);
      expect(result.method).toBe("snapshot");
      expect(result.provenance).toBe("verified_snapshot");
      expect(result.sourceId).toBe("register-alpha");
      expect(result.scopeId).toBe("scope:policy");
      expect(result.revision).toBe("reg-7");
      expect(result.coveredFrom).toBe(VALID_FROM);
      expect(result.coveredUntil).toBe(VALID_UNTIL);
      expect(result.signerPrincipalId).toBe(signer.principalId);
      expect(result.payloadHash).toBe(coverageSnapshotPayloadHash(basePayload()));
      expect(result.proof).toMatchObject({
        method: "snapshot",
        sourceId: "register-alpha",
        scopeId: "scope:policy",
        revision: "reg-7",
      });
      expect(result.reason).toBeNull();
      expect(result.failure).toBeNull();
    }
  });

  test("pre-verified snapshot result is accepted; forged plain object claiming verified:true fails closed", () => {
    const signed = signCoverageSnapshot(basePayload(), signer);
    const verified = verifyCoverageSnapshot(
      signed,
      verifyOpts({ allowedScopes: query.allowedScopes }),
    );
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;

    const accepted = evaluateVerifiedCoverage({
      query,
      verifiedSnapshot: verified,
    });
    expect(accepted.complete).toBe(true);
    expect(accepted.signed).toBe(true);

    const forged = {
      ...verified,
      ok: true as const,
      verified: true as const,
      signed: true as const,
    };
    const rejected = evaluateVerifiedCoverage({
      query,
      verifiedSnapshot: forged,
    });
    expect(rejected.complete).toBe(false);
    expect(rejected.signed).toBe(false);
    if (!rejected.complete) expect(rejected.reason).toBe("invalid_signature");
  });

  test("forged declarative signed:true coverage without Ed25519 signature fails closed", () => {
    const forgedLegacy = {
      proof: {
        method: "snapshot",
        scopeId: "scope:policy",
        revision: "reg-7",
        subject: "project:alpha",
        setting: "workshop.reservation",
        asOfValid: MID,
        signed: true,
        authorized: true,
        coveredFrom: VALID_FROM,
        coveredTo: VALID_UNTIL,
        truncated: false,
        overflowed: false,
        partialSync: false,
        stale: false,
        missingFeeds: false,
        unresolvedGaps: false,
        scopeRestricted: false,
        filteredRequiredRecords: false,
        changedSince: false,
      },
    };
    const legacyResult = evaluateVerifiedCoverage({
      query,
      snapshot: forgedLegacy,
      policy: snapshotPolicy,
      principals,
    });
    expect(legacyResult.complete).toBe(false);
    expect(legacyResult.authoritative).toBe(false);
    expect(legacyResult.signed).toBe(false);
    if (!legacyResult.complete) expect(legacyResult.reason).toBe("missing_signature");

    const forgedRaw = {
      ...basePayload(),
      signed: true,
      signerPrincipalId: signer.principalId,
    };
    const rawResult = evaluateVerifiedCoverage({
      query,
      snapshot: forgedRaw,
      policy: snapshotPolicy,
      principals,
    });
    expect(rawResult.complete).toBe(false);
    expect(rawResult.signed).toBe(false);
    if (!rawResult.complete) expect(rawResult.reason).toBe("missing_signature");
  });

  test("tampered, wrong-signer, revoked-signer, stale and out-of-interval snapshots fail closed", () => {
    const signed = signCoverageSnapshot(basePayload(), signer);

    const tampered = {
      ...signed,
      recordHashes: [...signed.recordHashes, sha256Hex("evil-record")],
    };
    const tamperedResult = evaluateVerifiedCoverage({
      query,
      snapshot: tampered,
      policy: snapshotPolicy,
      principals,
    });
    expect(tamperedResult.complete).toBe(false);
    expect(tamperedResult.signed).toBe(false);
    if (!tamperedResult.complete) {
      expect(tamperedResult.reason).toBe("payload_hash_mismatch");
    }

    const unauthorized = signCoverageSnapshot(basePayload(), otherSigner);
    const unauthorizedResult = evaluateVerifiedCoverage({
      query,
      snapshot: unauthorized,
      policy: snapshotPolicy,
      principals,
    });
    expect(unauthorizedResult.complete).toBe(false);
    if (!unauthorizedResult.complete) {
      expect(unauthorizedResult.reason).toBe("unauthorized_signer");
    }

    const revoked = signCoverageSnapshot(basePayload(), revokedSigner);
    const revokedResult = evaluateVerifiedCoverage({
      query,
      snapshot: revoked,
      policy: snapshotPolicy,
      principals,
    });
    expect(revokedResult.complete).toBe(false);
    if (!revokedResult.complete) expect(revokedResult.reason).toBe("signer_revoked");

    const staleResult = evaluateVerifiedCoverage({
      query,
      snapshot: signed,
      policy: snapshotPolicy,
      principals,
      expectedRevision: "reg-8",
    });
    expect(staleResult.complete).toBe(false);
    if (!staleResult.complete) expect(staleResult.reason).toBe("stale_revision");

    const outsideResult = evaluateVerifiedCoverage({
      query: { ...query, asOfValid: VALID_UNTIL },
      snapshot: signed,
      policy: snapshotPolicy,
      principals,
    });
    expect(outsideResult.complete).toBe(false);
    if (!outsideResult.complete) {
      expect(outsideResult.reason).toBe("outside_covered_interval");
    }

    const nonExhaustive = signCoverageSnapshot(
      basePayload({ exhaustive: false }),
      signer,
    );
    const nonExhaustiveResult = evaluateVerifiedCoverage({
      query,
      snapshot: nonExhaustive,
      policy: snapshotPolicy,
      principals,
    });
    expect(nonExhaustiveResult.complete).toBe(false);
    if (!nonExhaustiveResult.complete) {
      expect(nonExhaustiveResult.reason).toBe("not_exhaustive");
    }

    const wrongSubject = evaluateVerifiedCoverage({
      query: { ...query, subject: "project:beta" },
      snapshot: signed,
      policy: snapshotPolicy,
      principals,
    });
    expect(wrongSubject.complete).toBe(false);
    if (!wrongSubject.complete) expect(wrongSubject.reason).toBe("subject_mismatch");
  });

  test("missing register, stale revision, partial sync, overflow, truncation, gaps and scope restriction fail closed", () => {
    const baseRegister: CoverageRegisterState = {
      registerId: "register-alpha",
      scopeId: "scope:register",
      revision: "reg-7",
      expectedRevision: "reg-7",
      configured: true,
      included: true,
      feedState: "current",
      matchingEvents: 2,
      exhaustive: true,
    };

    const complete = evaluateVerifiedCoverage({ query, register: baseRegister });
    expect(complete.complete).toBe(true);
    if (complete.complete) {
      expect(complete.authoritative).toBe(true);
      expect(complete.signed).toBe(false);
      expect(complete.method).toBe("register");
      expect(complete.provenance).toBe("authoritative_register");
      expect(complete.revision).toBe("reg-7");
      expect(complete.reason).toBeNull();
    }

    const cases: Array<{
      label: string;
      input: Parameters<typeof evaluateVerifiedCoverage>[0];
      reason: VerifiedCoverageFailureReason;
    }> = [
      {
        label: "missing register",
        input: { query },
        reason: "missing_register",
      },
      {
        label: "empty required sources",
        input: { query, requiredSources: [] },
        reason: "missing_register",
      },
      {
        label: "stale expected revision",
        input: { query, register: { ...baseRegister, expectedRevision: "reg-8" } },
        reason: "stale_revision",
      },
      {
        label: "stale revision via top-level expectation",
        input: { query, register: baseRegister, expectedRevision: "reg-8" },
        reason: "stale_revision",
      },
      {
        label: "stale flag",
        input: { query, register: { ...baseRegister, stale: true } },
        reason: "stale_revision",
      },
      {
        label: "partial feed state",
        input: { query, register: { ...baseRegister, feedState: "partial" } },
        reason: "partial_sync",
      },
      {
        label: "interrupted feed state",
        input: { query, register: { ...baseRegister, feedState: "interrupted" } },
        reason: "partial_sync",
      },
      {
        label: "partial sync flag",
        input: { query, register: { ...baseRegister, partialSync: true } },
        reason: "partial_sync",
      },
      {
        label: "overflow flag",
        input: { query, register: { ...baseRegister, overflowed: true } },
        reason: "overflow",
      },
      {
        label: "matching events over cap",
        input: { query, register: { ...baseRegister, matchingEvents: 33 } },
        reason: "overflow",
      },
      {
        label: "lookup overflow sentinel",
        input: { query, register: baseRegister, lookup: { overflowSentinel: true } },
        reason: "overflow",
      },
      {
        label: "missing feed",
        input: { query, register: { ...baseRegister, feedState: "missing" } },
        reason: "missing_source",
      },
      {
        label: "missing feed flag",
        input: { query, register: { ...baseRegister, missingFeeds: true } },
        reason: "missing_source",
      },
      {
        label: "truncated register",
        input: { query, register: { ...baseRegister, truncated: true } },
        reason: "truncated",
      },
      {
        label: "not exhaustive",
        input: { query, register: { ...baseRegister, exhaustive: false } },
        reason: "not_exhaustive",
      },
      {
        label: "unconfigured register",
        input: { query, register: { ...baseRegister, configured: false } },
        reason: "unconfigured_register",
      },
      {
        label: "unauthorized register source",
        input: { query, register: { ...baseRegister, authorized: false } },
        reason: "unconfigured_register",
      },
      {
        label: "excluded register",
        input: { query, register: { ...baseRegister, included: false } },
        reason: "excluded_source",
      },
      {
        label: "scope restricted",
        input: {
          query: { ...query, allowedScopes: ["scope:policy"] },
          register: baseRegister,
        },
        reason: "scope_restricted",
      },
      {
        label: "changed since snapshot",
        input: { query, register: { ...baseRegister, changedSinceSnapshot: true } },
        reason: "changed_since_snapshot",
      },
      {
        label: "unresolved gap",
        input: { query, register: { ...baseRegister, unresolvedGaps: ["sync-gap"] } },
        reason: "unresolved_gap",
      },
      {
        label: "filtered required record",
        input: {
          query,
          register: { ...baseRegister, filteredRequiredRecords: true },
        },
        reason: "filtered_required_record",
      },
      {
        label: "lookup mismatch",
        input: { query, register: baseRegister, lookup: { subject: "project:beta" } },
        reason: "lookup_mismatch",
      },
      {
        label: "lookup stale revision",
        input: { query, register: baseRegister, lookup: { revision: "reg-6" } },
        reason: "stale_revision",
      },
      {
        label: "required source passes but second is partial",
        input: {
          query,
          register: baseRegister,
          requiredSources: [
            {
              ...baseRegister,
              registerId: "register-second",
              scopeId: "scope:policy",
              partialSync: true,
            },
          ],
        },
        reason: "partial_sync",
      },
    ];

    for (const entry of cases) {
      const result = evaluateVerifiedCoverage(entry.input);
      expect({
        label: entry.label,
        complete: result.complete,
        reason: result.complete ? null : result.reason,
        signed: result.signed,
      }).toEqual({
        label: entry.label,
        complete: false,
        reason: entry.reason,
        signed: false,
      });
    }
  });
});

describe("forged caller coverage cannot promote unknown to supported in authoritative mode", () => {
  const evidenceContent = "Project alpha may reserve the workshop for 4 hours.";
  const evidenceContentHash = sha256Hex(evidenceContent);
  const grantStatement = {
    schema: DECISION_STATEMENT_SCHEMA,
    reference: "grant-alpha-4h",
    role: "grant" as const,
    subject: "project:alpha",
    setting: "workshop.reservation",
    value: "4",
    unit: "hours",
    validAt: T0,
    invalidAt: T2,
  };
  const grantContent = decisionContent(grantStatement);
  const grantClaimKey = decisionClaimKey(grantStatement);
  const grantPayloadHash = decisionBeliefPayloadHash({
    scopeId: "scope:register",
    kind: "fact",
    claimKey: grantClaimKey,
    content: grantContent,
    derivedFrom: ["ev-grant"],
    validAt: T0,
    invalidAt: T2,
    integrity: "trusted_human",
  });
  const author = generateKeypair("human:p57-author", "human");
  const approver = generateKeypair("human:p57-approver", "human");
  const approvalTime = T0 + 1000;
  const resolutionPolicy: ResolutionAuthorityPolicy = {
    schema: RESOLUTION_AUTHORITY_POLICY_SCHEMA,
    revision: "p57-resolution-policy@1",
    effectiveFrom: T0 - 10_000,
    issuedAt: T0 - 10_000,
    settings: [
      {
        setting: "workshop.reservation",
        defaultSourceScopes: ["scope:handbook"],
        registerSourceScopes: ["scope:register"],
        decisionScopes: ["scope:register"],
        decisionMakerPrincipalIds: [approver.principalId],
      },
    ],
  };
  const approvalPolicy: AuthorityPolicy = {
    schema: AUTHORITY_POLICY_SCHEMA,
    revision: "p57-approval-policy@1",
    settings: {
      "workshop.reservation": {
        sources: ["scope:register"],
        decisionMakers: [
          { principalId: approver.principalId, grantedAt: T0 - 10_000 },
        ],
      },
    },
  };
  const auditEntryBody = {
    seq: 1,
    scopeId: "scope:register",
    entryType: "belief.approve",
    targetId: "belief-grant-alpha-4h",
    payloadHash: grantPayloadHash,
    prevHash: "0".repeat(64),
    signedBy: approver.principalId,
    createdAt: approvalTime,
  };
  const auditEntryHash = sha256Hex(canonicalize(auditEntryBody));
  const auditEntry: SignedAuditRecord = {
    ...auditEntryBody,
    entryHash: auditEntryHash,
    signature: signPayload(auditEntryHash, approver.privateKeyPem),
  };
  const approvalPrincipals: ApprovalPrincipal[] = [
    {
      principalId: approver.principalId,
      kind: approver.kind,
      publicKeyPem: approver.publicKeyPem,
    },
    {
      principalId: author.principalId,
      kind: author.kind,
      publicKeyPem: author.publicKeyPem,
    },
  ];
  const signedApprovals: SignedApprovalSeam = {
    policy: approvalPolicy,
    auditEntries: [auditEntry],
    principals: approvalPrincipals,
  };
  const AS_OF_VALID = Date.UTC(2026, 11, 24, 12, 0, 0);
  const AS_OF_RECORDED = Date.UTC(2026, 11, 24, 12, 5, 0);
  const grantEvidence = {
    id: "ev-grant",
    scopeId: "scope:register",
    content: evidenceContent,
    contentHash: evidenceContentHash,
    recordedAt: T0,
    validAt: T0,
    status: "active",
  };
  const grantBelief = {
    id: "belief-grant-alpha-4h",
    scopeId: "scope:register",
    kind: "fact",
    claimKey: grantClaimKey,
    content: grantContent,
    contentHash: sha256Hex(grantContent),
    parents: [
      {
        scopeId: "scope:register",
        evidenceId: "ev-grant",
        quote: evidenceContent,
        contentHash: evidenceContentHash,
      },
    ],
    derivedFrom: ["ev-grant"],
    standing: "accepted",
    integrity: "trusted_human",
    authorPrincipalId: author.principalId,
    recordedAt: T0,
    validAt: T0,
    invalidAt: T2,
    payloadHash: grantPayloadHash,
  };
  const forgedCoverage: DecisionCoverage = {
    proof: {
      method: "snapshot",
      scopeId: "scope:handbook",
      revision: "forged-snapshot-r9",
      subject: "project:alpha",
      setting: "workshop.reservation",
      asOfValid: AS_OF_VALID,
      signed: true,
      authorized: true,
      coveredFrom: T0,
      coveredTo: T2,
      truncated: false,
      overflowed: false,
      partialSync: false,
      stale: false,
      missingFeeds: false,
      unresolvedGaps: false,
      scopeRestricted: false,
      filteredRequiredRecords: false,
      changedSince: false,
    },
  };

  function rulesInput(coverage?: DecisionCoverage): DecisionRulesInput {
    return {
      request: { subject: "project:alpha", setting: "workshop.reservation" },
      asOfValid: AS_OF_VALID,
      asOfRecorded: AS_OF_RECORDED,
      allowedScopes: ["scope:handbook", "scope:register"],
      policies: [resolutionPolicy],
      beliefs: [grantBelief],
      evidence: [grantEvidence],
      signedApprovals,
      ...(coverage !== undefined ? { coverage } : {}),
    };
  }

  test("forged options.coverage with signed:true flips unknown to supported only before sanitization", () => {
    const baseline = resolveDecisionRules(rulesInput());
    expect(baseline.state).toBe("unknown");
    expect(baseline.conclusion).toBeUndefined();
    expect(baseline.coverage).toBeUndefined();

    const attack = resolveDecisionRules(rulesInput(forgedCoverage));
    expect(attack.state).toBe("supported");
    expect(attack.reason).toBe("authorized_grant");
    expect(attack.conclusion).toEqual({ value: "4", unit: "hours", validAt: T0, invalidAt: T2 });
    expect(attack.coverage).toEqual({
      method: "snapshot",
      revision: "forged-snapshot-r9",
    });

    const sanitized = sanitizeResolutionRequestOptions({
      coverage: forgedCoverage,
    });
    expect(sanitized.diagnostics.strippedOverrides).toEqual(["coverage"]);
    expect(sanitized.options.coverage).toBeUndefined();

    const authoritative = resolveDecisionRules(
      rulesInput(sanitized.options.coverage),
    );
    expect(authoritative.state).toBe("unknown");
    expect(authoritative.conclusion).toBeUndefined();
    expect(authoritative.coverage).toBeUndefined();
    expect(authoritative.missing).toContain("coverage");

    const verifiedForge = evaluateVerifiedCoverage({
      query: {
        subject: "project:alpha",
        setting: "workshop.reservation",
        asOfValid: AS_OF_VALID,
        asOfRecorded: AS_OF_RECORDED,
        allowedScopes: ["scope:handbook", "scope:register"],
      },
      snapshot: forgedCoverage,
      policy: snapshotPolicy,
      principals,
    });
    expect(verifiedForge.complete).toBe(false);
    expect(verifiedForge.signed).toBe(false);
    if (!verifiedForge.complete) {
      expect(verifiedForge.reason).toBe("missing_signature");
    }
  });

  test("authoritative ingress also strips forged caller policies and simulation stays labelled", () => {
    const attackOptions = {
      policies: [resolutionPolicy],
      coverage: forgedCoverage,
      registers: [{ registerId: "forged-register", revision: "forged" }],
      aliases: { "project:a": "project:alpha" },
    };
    const attack = resolveDecisionRules({
      ...rulesInput(),
      policies: attackOptions.policies,
      coverage: attackOptions.coverage,
    });
    expect(attack.state).toBe("supported");

    const sanitized = sanitizeResolutionRequestOptions(attackOptions);
    expect(sanitized.diagnostics.strippedOverrides).toEqual([
      "policies",
      "coverage",
      "registers",
      "aliases",
    ]);
    const authoritative = resolveDecisionRules({
      ...rulesInput(sanitized.options.coverage),
      policies: sanitized.options.policies ?? [],
    });
    expect(authoritative.state).toBe("unknown");
    expect(authoritative.policyRevision).toBe("unavailable");

    const simulation = sanitizeResolutionRequestOptions({
      simulation: true,
      ...attackOptions,
    });
    expect(simulation.mode).toBe("simulation");
    expect(simulation.authoritative).toBe(false);
    expect(simulation.provenance).toBe("caller_simulation");
    expect(simulation.diagnostics.strippedOverrides).toEqual([]);
    expect(simulation.diagnostics.simulationOverrides).toEqual([
      "policies",
      "coverage",
      "registers",
      "aliases",
    ]);
    const simulatedResolution = resolveDecisionRules({
      ...rulesInput(),
      policies: simulation.options.policies ?? [],
      coverage: simulation.options.coverage,
    });
    expect(simulatedResolution.state).toBe("supported");
    const stamped = stampResolutionResult(
      { status: "ok", items: [], resolution: simulatedResolution },
      simulation,
    );
    expect(stamped.authoritative).toBe(false);
    expect(stamped.provenance).toBe("caller_simulation");
    expect(stamped.resolution.authoritative).toBe(false);
    expect(stamped.resolution.provenance).toBe("caller_simulation");
    expect(stamped.simulation?.nonAuthoritative).toBe(true);
  });
});
