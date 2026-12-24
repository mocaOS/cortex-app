/**
 * Wave 52 (§4.1) — approval evidence adapter tests.
 *
 * Positive signed-audit controls are paired with discriminating negatives for
 * the five assignment cases: author versus approver, exact payload hash,
 * authorized setting, revoked membership, and metadata-only claims. All times
 * are fixed UTC milliseconds; membership intervals are half-open.
 */

import { describe, expect, test } from "bun:test";

import {
  AUTHORITY_POLICY_SCHEMA,
  isAuthorizedSettingSource,
  verifyApprovalEvidence,
  type ApprovalBeliefProjection,
  type ApprovalEvidenceInput,
  type ApprovalPrincipal,
  type AuthorityPolicy,
  type SignedAuditRecord,
} from "../src/p52-authority.ts";
import { canonicalize, generateKeypair, sha256Hex, signPayload } from "../src/crypto.ts";
import { CortexEngine } from "../src/engine.ts";
import type { PrincipalKeypair } from "../src/types.ts";

const T0 = Date.UTC(2026, 11, 23, 9, 0, 0);
const T1 = T0 + 60_000;
const T2 = T0 + 120_000;
const T3 = T0 + 180_000;
const T4 = T0 + 240_000;
const REVOKED_AT = T3;

const author = generateKeypair("human:workshop-author", "human");
const approver = generateKeypair("human:facilities-lead", "human");
const curator = generateKeypair("curator:workshop-curator", "curator");
const otherHuman = generateKeypair("human:other-setting-lead", "human");
const agent = generateKeypair("agent:workshop-bot", "agent", "machine-1", author.principalId);

const principals: ApprovalPrincipal[] = [author, approver, curator, otherHuman, agent];

function makePolicy(
  overrides: Partial<Record<string, AuthorityPolicy["settings"][string]>> = {},
): AuthorityPolicy {
  return {
    schema: AUTHORITY_POLICY_SCHEMA,
    revision: "w52-authority-policy@1",
    settings: {
      "workshop.reserve": {
        sources: ["scope:handbook"],
        decisionMakers: [
          { principalId: approver.principalId, grantedAt: T0, revokedAt: REVOKED_AT },
          { principalId: curator.principalId, grantedAt: T0, revokedAt: REVOKED_AT },
        ],
      },
      "equipment.reserve": {
        sources: ["scope:handbook"],
        decisionMakers: [{ principalId: otherHuman.principalId, grantedAt: T0 }],
      },
      ...overrides,
    },
  };
}

const payloadHash = sha256Hex(
  canonicalize({
    scopeId: "scope:project-a",
    kind: "fact",
    claimKey: "workshop.reserve#project-a",
    content: "Project A may reserve the workshop for four hours through Friday.",
    derivedFrom: ["evidence:approval-a"],
    validAt: T1,
    invalidAt: T4,
  }),
);

function makeBelief(
  overrides: Partial<ApprovalBeliefProjection> = {},
): ApprovalBeliefProjection {
  return {
    id: "belief-grant-project-a",
    scopeId: "scope:project-a",
    payloadHash,
    authorPrincipalId: author.principalId,
    standing: "accepted",
    kind: "fact",
    role: "grant",
    setting: "workshop.reserve",
    ...overrides,
  };
}

function makeAuditEntry(
  signer: PrincipalKeypair,
  input: {
    seq?: number;
    scopeId?: string;
    entryType?: string;
    targetId?: string;
    payloadHash?: string;
    prevHash?: string;
    createdAt?: number;
    metadata?: Record<string, unknown>;
  } = {},
): SignedAuditRecord {
  const seq = input.seq ?? 7;
  const scopeId = input.scopeId ?? "scope:project-a";
  const entryType = input.entryType ?? "belief.approve";
  const targetId = input.targetId ?? "belief-grant-project-a";
  const signedPayloadHash = input.payloadHash ?? payloadHash;
  const prevHash = input.prevHash ?? "0".repeat(64);
  const createdAt = input.createdAt ?? T1;
  const body = {
    seq,
    scopeId,
    entryType,
    targetId,
    payloadHash: signedPayloadHash,
    prevHash,
    signedBy: signer.principalId,
    createdAt,
  };
  const entryHash = sha256Hex(canonicalize(body));
  const signature = signPayload(entryHash, signer.privateKeyPem);
  return {
    seq,
    scopeId,
    entryType,
    targetId,
    payloadHash: signedPayloadHash,
    prevHash,
    entryHash,
    signature,
    signedBy: signer.principalId,
    createdAt,
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
  };
}

function baseInput(overrides: Partial<ApprovalEvidenceInput> = {}): ApprovalEvidenceInput {
  return {
    policy: makePolicy(),
    setting: "workshop.reserve",
    belief: makeBelief(),
    auditEntries: [makeAuditEntry(approver)],
    principals,
    asOfRecorded: T2,
    ...overrides,
  };
}

describe("verifyApprovalEvidence — positive signed audit control", () => {
  test("accepts a distinct authorized human's signed belief.approve bound to the exact payload", () => {
    const entry = makeAuditEntry(approver);
    const result = verifyApprovalEvidence(baseInput({ auditEntries: [entry] }));
    expect(result).toEqual({
      ok: true,
      approvalAuditHash: entry.entryHash,
      approverPrincipalId: approver.principalId,
      approverKind: "human",
      authorPrincipalId: author.principalId,
      targetId: "belief-grant-project-a",
      scopeId: "scope:project-a",
      setting: "workshop.reserve",
      payloadHash,
      approvedAt: T1,
      policyRevision: "w52-authority-policy@1",
    });
  });

  test("accepts a distinct curator and ignores unsigned metadata labels", () => {
    const entry = makeAuditEntry(curator, {
      metadata: {
        approvedBy: otherHuman.principalId,
        setting: "equipment.reserve",
        role: "request",
        authorized: true,
      },
    });
    const result = verifyApprovalEvidence(
      baseInput({
        belief: makeBelief({
          metadata: { standing: "accepted", approvedBy: otherHuman.principalId },
        }),
        auditEntries: [entry],
      }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.approverPrincipalId).toBe(curator.principalId);
      expect(result.approverKind).toBe("curator");
      expect(result.approvalAuditHash).toBe(entry.entryHash);
    }
  });

  test("accepts a real engine belief.approve audit record", async () => {
    const engine = new CortexEngine({ now: () => T1 });
    const engineAuthor = generateKeypair("agent:p52-real-author", "agent");
    const engineApprover = generateKeypair("human:p52-real-approver", "human");
    engine.registerPrincipal(engineAuthor);
    engine.registerPrincipal(engineApprover);
    const scope = engine.createScope({ name: "W52 real org", kind: "org" }, engineApprover);
    const evidence = await engine.recordEvidence(
      { scopeId: scope.id, content: "Project A workshop reservation is four hours." },
      engineAuthor,
    );
    const belief = await engine.assertBelief(
      {
        scopeId: scope.id,
        kind: "fact",
        claimKey: "workshop.reserve#project-a",
        content: "Project A may reserve the workshop for four hours.",
        derivedFrom: [evidence.id],
      },
      engineAuthor,
    );
    const approved = engine.approveBelief(belief.id, belief.payloadHash, engineApprover);
    const realPolicy: AuthorityPolicy = {
      schema: AUTHORITY_POLICY_SCHEMA,
      revision: "w52-real-policy@1",
      settings: {
        "workshop.reserve": {
          sources: [scope.id],
          decisionMakers: [{ principalId: engineApprover.principalId, grantedAt: T0 }],
        },
      },
    };
    const result = verifyApprovalEvidence({
      policy: realPolicy,
      setting: "workshop.reserve",
      belief: approved.belief,
      auditEntries: engine.writeGateway.auditEntries(),
      principals: engine.listPrincipals(),
      asOfRecorded: T1,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.approvalAuditHash).toBe(approved.auditHash);
      expect(result.approverPrincipalId).toBe(engineApprover.principalId);
      expect(result.payloadHash).toBe(approved.belief.payloadHash);
    }
  });

  test("authorized setting sources are explicit and versioned", () => {
    const policy = makePolicy();
    expect(isAuthorizedSettingSource(policy, "workshop.reserve", "scope:handbook")).toBe(true);
    expect(isAuthorizedSettingSource(policy, "workshop.reserve", "scope:other")).toBe(false);
    expect(isAuthorizedSettingSource(policy, "missing.setting", "scope:handbook")).toBe(false);
    expect(
      isAuthorizedSettingSource(
        { ...policy, schema: "cortex/authority-policy@2" as typeof AUTHORITY_POLICY_SCHEMA },
        "workshop.reserve",
        "scope:handbook",
      ),
    ).toBe(false);
  });
});

describe("author versus approver", () => {
  test("rejects self-approval even when the author is an authorized human", () => {
    const policy = makePolicy({
      "workshop.reserve": {
        sources: ["scope:handbook"],
        decisionMakers: [
          { principalId: author.principalId, grantedAt: T0 },
          { principalId: approver.principalId, grantedAt: T0 },
        ],
      },
    });
    const result = verifyApprovalEvidence(
      baseInput({ policy, auditEntries: [makeAuditEntry(author)] }),
    );
    expect(result).toEqual({ ok: false, reason: "self_approval" });
  });

  test("rejects agent/service signers and requires a human or curator membership", () => {
    const policy = makePolicy({
      "workshop.reserve": {
        sources: ["scope:handbook"],
        decisionMakers: [{ principalId: agent.principalId, grantedAt: T0 }],
      },
    });
    const result = verifyApprovalEvidence(
      baseInput({ policy, auditEntries: [makeAuditEntry(agent)] }),
    );
    expect(result).toEqual({ ok: false, reason: "approver_not_human_or_curator" });
  });

  test("distinct authorized human passes where identical approval without authorization fails", () => {
    const positive = verifyApprovalEvidence(baseInput());
    const negative = verifyApprovalEvidence(
      baseInput({ auditEntries: [makeAuditEntry(otherHuman)] }),
    );
    expect(positive.ok).toBe(true);
    expect(negative).toEqual({ ok: false, reason: "approver_not_authorized" });
  });
});

describe("exact payload hash and target binding", () => {
  test("rejects a signed approval bound to a different exact payload hash", () => {
    const otherHash = `${payloadHash.slice(0, -1)}${payloadHash.endsWith("0") ? "1" : "0"}`;
    const result = verifyApprovalEvidence(
      baseInput({ auditEntries: [makeAuditEntry(approver, { payloadHash: otherHash })] }),
    );
    expect(result).toEqual({ ok: false, reason: "payload_hash_mismatch" });
  });

  test("rejects uppercase/whitespace variants and malformed belief hashes", () => {
    const uppercase = makeAuditEntry(approver, { payloadHash: payloadHash.toUpperCase() });
    expect(verifyApprovalEvidence(baseInput({ auditEntries: [uppercase] }))).toEqual({
      ok: false,
      reason: "payload_hash_mismatch",
    });
    expect(
      verifyApprovalEvidence(
        baseInput({ belief: makeBelief({ payloadHash: `${payloadHash} ` }) }),
      ),
    ).toEqual({ ok: false, reason: "invalid_belief" });
    expect(
      verifyApprovalEvidence(baseInput({ belief: makeBelief({ payloadHash: "abc" }) })),
    ).toEqual({ ok: false, reason: "invalid_belief" });
  });

  test("rejects a tampered payload hash that no longer matches the signed audit record", () => {
    const entry = makeAuditEntry(approver);
    const tampered: SignedAuditRecord = {
      ...entry,
      payloadHash: `${payloadHash.slice(0, -1)}${payloadHash.endsWith("a") ? "b" : "a"}`,
    };
    expect(verifyApprovalEvidence(baseInput({ auditEntries: [tampered] }))).toEqual({
      ok: false,
      reason: "invalid_audit_record",
    });
  });

  test("rejects approval records for another target or scope", () => {
    expect(
      verifyApprovalEvidence(
        baseInput({ auditEntries: [makeAuditEntry(approver, { targetId: "belief-other" })] }),
      ),
    ).toEqual({ ok: false, reason: "missing_approval" });
    expect(
      verifyApprovalEvidence(
        baseInput({ auditEntries: [makeAuditEntry(approver, { scopeId: "scope:project-b" })] }),
      ),
    ).toEqual({ ok: false, reason: "scope_mismatch" });
  });

  test("rejects a signature from an unregistered signer or a corrupted signature", () => {
    expect(
      verifyApprovalEvidence(baseInput({ principals: [curator, otherHuman, agent] })),
    ).toEqual({ ok: false, reason: "unknown_signer" });
    const entry = makeAuditEntry(approver);
    const lastNibble = entry.signature.endsWith("0") ? "1" : "0";
    const badSignature: SignedAuditRecord = {
      ...entry,
      signature: `${entry.signature.slice(0, -1)}${lastNibble}`,
    };
    expect(verifyApprovalEvidence(baseInput({ auditEntries: [badSignature] }))).toEqual({
      ok: false,
      reason: "invalid_audit_record",
    });
  });
});

describe("authorized setting", () => {
  test("rejects a setting absent from the versioned policy", () => {
    const result = verifyApprovalEvidence(
      baseInput({ setting: "maintenance.window", belief: makeBelief({ setting: "maintenance.window" }) }),
    );
    expect(result).toEqual({ ok: false, reason: "setting_not_authorized" });
  });

  test("rejects an approver authorized for another setting only", () => {
    const result = verifyApprovalEvidence(
      baseInput({
        setting: "equipment.reserve",
        belief: makeBelief({ setting: "equipment.reserve" }),
      }),
    );
    expect(result).toEqual({ ok: false, reason: "approver_not_authorized" });
  });

  test("rejects a belief whose signed decision setting disagrees with the request setting", () => {
    const result = verifyApprovalEvidence(
      baseInput({ belief: makeBelief({ setting: "equipment.reserve" }) }),
    );
    expect(result).toEqual({ ok: false, reason: "setting_mismatch" });
  });

  test("rejects unknown policy versions and empty revisions", () => {
    expect(
      verifyApprovalEvidence(
        baseInput({
          policy: { ...makePolicy(), schema: "cortex/authority-policy@2" as typeof AUTHORITY_POLICY_SCHEMA },
        }),
      ),
    ).toEqual({ ok: false, reason: "invalid_policy" });
    expect(
      verifyApprovalEvidence(baseInput({ policy: { ...makePolicy(), revision: "  " } })),
    ).toEqual({ ok: false, reason: "invalid_policy" });
  });
});

describe("revoked membership and half-open clock boundaries", () => {
  test("accepts an approval inside the membership interval and before the pinned recorded clock", () => {
    expect(verifyApprovalEvidence(baseInput({ asOfRecorded: T3 - 1 })).ok).toBe(true);
  });

  test("rejects approval at the exact revocation instant (half-open interval)", () => {
    const result = verifyApprovalEvidence(
      baseInput({ asOfRecorded: REVOKED_AT, auditEntries: [makeAuditEntry(approver, { createdAt: REVOKED_AT })] }),
    );
    expect(result).toEqual({ ok: false, reason: "membership_revoked" });
  });

  test("rejects an earlier approval when membership is revoked at the current recorded clock", () => {
    expect(verifyApprovalEvidence(baseInput({ asOfRecorded: REVOKED_AT }))).toEqual({
      ok: false,
      reason: "membership_revoked",
    });
  });

  test("rejects approval recorded before the membership grant", () => {
    const policy = makePolicy({
      "workshop.reserve": {
        sources: ["scope:handbook"],
        decisionMakers: [
          { principalId: approver.principalId, grantedAt: T2, revokedAt: T4 },
        ],
      },
    });
    expect(verifyApprovalEvidence(baseInput({ policy, asOfRecorded: T2 }))).toEqual({
      ok: false,
      reason: "membership_not_yet_granted",
    });
  });

  test("rejects a later approval when the recorded clock predates it", () => {
    expect(verifyApprovalEvidence(baseInput({ asOfRecorded: T0, auditEntries: [makeAuditEntry(approver)] }))).toEqual({
      ok: false,
      reason: "approval_after_clock",
    });
  });
});

describe("metadata-only and standing claims", () => {
  test("rejects metadata claiming approval when no signed belief.approve record exists", () => {
    const entry = makeAuditEntry(approver, {
      entryType: "belief.assert",
      metadata: {
        approvedBy: approver.principalId,
        approvalAuditHash: "a".repeat(64),
        setting: "workshop.reserve",
        role: "grant",
        authorized: true,
      },
    });
    expect(verifyApprovalEvidence(baseInput({ auditEntries: [entry] }))).toEqual({
      ok: false,
      reason: "missing_approval",
    });
  });

  test("rejects metadata claiming an authorized approver when the signer belongs to another setting", () => {
    const entry = makeAuditEntry(otherHuman, {
      metadata: {
        approvedBy: approver.principalId,
        approver: approver.principalId,
        setting: "workshop.reserve",
        authorized: true,
      },
    });
    expect(verifyApprovalEvidence(baseInput({ auditEntries: [entry] }))).toEqual({
      ok: false,
      reason: "approver_not_authorized",
    });
  });

  test("rejects metadata claiming accepted standing when the signed belief standing is proposed", () => {
    const result = verifyApprovalEvidence(
      baseInput({
        belief: makeBelief({
          standing: "proposed",
          metadata: { standing: "accepted", approvedBy: approver.principalId },
        }),
      }),
    );
    expect(result).toEqual({ ok: false, reason: "standing_not_accepted" });
  });

  test("rejects a request-role claim even with signed approval evidence", () => {
    const result = verifyApprovalEvidence(
      baseInput({ belief: makeBelief({ role: "request" }) }),
    );
    expect(result).toEqual({ ok: false, reason: "role_does_not_require_approval" });
  });

  test("rejects non-fact/procedure belief kinds as decision evidence", () => {
    const result = verifyApprovalEvidence(
      baseInput({ belief: makeBelief({ kind: "summary" }) }),
    );
    expect(result).toEqual({ ok: false, reason: "invalid_belief" });
  });
});
