/**
 * Wave 53 — pure impact projection controls.
 *
 * Pinned here:
 *  1. Withdrawn support is projected per section and per compiled-skill rule,
 *     including transitive derivation closure, while independently supported
 *     sections/rules and neighboring records stay retained.
 *  2. All five mutation kinds carry distinct labels and confirmation keys and
 *     distinct effects; only permanent forget is local erasure.
 *  3. First-read projection exposes only retained material (warm-cache safety).
 *  4. Handoffs referencing withdrawn support need revalidation; others survive.
 *  5. Verified local changes, acknowledged copies and unknown/offline copies are
 *     separate; a local deletion certificate never implies remote erasure.
 *  6. Submit-time recheck rejects stale scope, affected version, authorization
 *     and digest; inputs are never mutated (deep-frozen records).
 */

import { describe, expect, test } from "bun:test";

import {
  IMPACT_MUTATION_KINDS,
  IMPACT_MUTATION_METADATA,
  IMPACT_PREVIEW_SCHEMA,
  impactStateDigest,
  projectImpactPreview,
  recheckImpactPreview,
  type ImpactAuthorization,
  type ImpactCopyInput,
  type ImpactPreviewInput,
} from "../src/p53-impact.ts";

const SCOPE = "scope:workshop";
const REV = "rev-7";

const AUTH: ImpactAuthorization = {
  principalId: "human:facilities-lead",
  scopeId: SCOPE,
  allowed: true,
  revision: "policy-3",
  grantId: "grant-42",
};

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

function baseFixture(
  overrides: Partial<ImpactPreviewInput> = {},
  copyBuilder?: (stateDigest: string) => ImpactCopyInput[],
): ImpactPreviewInput {
  const input: ImpactPreviewInput = {
    scopeId: SCOPE,
    revision: REV,
    authorization: { ...AUTH },
    mutation: {
      id: "mutation:correction-1",
      kind: "correction",
      scopeId: SCOPE,
      withdrawnIds: ["ev-handbook"],
      replacementIds: ["ev-handbook-v2"],
    },
    dependencies: [
      { id: "belief:handbook", parents: ["ev-handbook"] },
      { id: "belief:mid", parents: ["ev-handbook"] },
      { id: "belief:page-derived", parents: ["belief:mid"] },
    ],
    sections: [
      {
        pageSlug: "workshop",
        sectionKey: "handbook",
        beliefId: "belief:handbook",
        version: 3,
        derivedFromIds: ["ev-handbook"],
      },
      {
        pageSlug: "workshop",
        sectionKey: "quoted",
        beliefId: "belief:quoted",
        version: 3,
        derivedFromIds: ["ev-handbook"],
      },
      {
        pageSlug: "workshop",
        sectionKey: "equipment",
        beliefId: "belief:equipment",
        version: 3,
        derivedFromIds: ["ev-equipment"],
      },
      {
        pageSlug: "workshop",
        sectionKey: "independent",
        beliefId: "belief:independent",
        version: 3,
        supportSets: [["ev-handbook"], ["ev-mirror"]],
      },
      {
        pageSlug: "workshop",
        sectionKey: "combined",
        beliefId: "belief:combined",
        version: 3,
        derivedFromIds: ["ev-handbook", "ev-mirror"],
      },
      {
        pageSlug: "workshop",
        sectionKey: "stale-page-derived",
        beliefId: "belief:page-derived",
        version: 3,
        derivedFromIds: ["ev-base"],
      },
    ],
    skills: [
      {
        slug: "workshop-skill",
        version: "1.2.0",
        scopeId: SCOPE,
        rules: [
          {
            beliefId: "belief:handbook",
            claimKey: "page:workshop#handbook",
            evidence: [{ evidenceId: "ev-handbook" }],
          },
          {
            beliefId: "belief:rule-quoted",
            claimKey: "page:workshop#quoted",
            evidenceIds: ["ev-handbook"],
          },
          {
            beliefId: "belief:equipment",
            claimKey: "page:workshop#equipment",
            evidence: [{ evidenceId: "ev-equipment" }],
          },
          {
            beliefId: "belief:rule-independent",
            claimKey: "page:workshop#independent",
            supportSets: [["ev-handbook"], ["ev-mirror"]],
          },
          {
            beliefId: "belief:rule-combined",
            claimKey: "page:workshop#combined",
            evidenceIds: ["ev-handbook", "ev-mirror"],
          },
        ],
      },
    ],
    handoffs: [
      { id: "handoff:affected", beliefIds: ["belief:handbook"] },
      { id: "handoff:transitive", beliefIds: ["belief:mid"] },
      { id: "handoff:clean", beliefIds: ["belief:equipment"] },
      { id: "handoff:evidence", beliefIds: [], evidenceIds: ["ev-handbook"] },
    ],
    copies: [],
    ...overrides,
  };
  if (copyBuilder) {
    input.copies = copyBuilder(impactStateDigest(input));
  }
  return input;
}

describe("p53 impact projection — retained and withdrawn support", () => {
  test("withdraws dependent sections/rules and preserves independent neighbors", () => {
    const input = baseFixture();
    const preview = projectImpactPreview(input);

    expect(preview.schema).toBe(IMPACT_PREVIEW_SCHEMA);
    expect(preview.scopeId).toBe(SCOPE);
    expect(preview.revision).toBe(REV);
    expect(preview.mutation.directWithdrawnIds).toEqual(["ev-handbook"]);
    // Transitive derivation closure: belief:mid derives from ev-handbook, and
    // belief:page-derived derives from belief:mid.
    expect(preview.mutation.withdrawnIds).toEqual([
      "belief:handbook",
      "belief:mid",
      "belief:page-derived",
      "ev-handbook",
    ]);

    const sectionStatus = Object.fromEntries(
      preview.sections.retained
        .map((section) => [section.sectionKey, section] as const)
        .concat(
          preview.sections.withdrawn.map((section) => [section.sectionKey, section] as const),
        )
        .map(([key, section]) => [
          key,
          { status: section.status, reason: section.reason, lost: section.lostSupportIds },
        ]),
    );
    expect(sectionStatus["handbook"]).toEqual({
      status: "withdrawn",
      reason: "record_withdrawn",
      lost: ["belief:handbook", "ev-handbook"],
    });
    expect(sectionStatus["quoted"]).toEqual({
      status: "withdrawn",
      reason: "support_withdrawn",
      lost: ["ev-handbook"],
    });
    expect(sectionStatus["combined"]).toEqual({
      status: "withdrawn",
      reason: "support_withdrawn",
      lost: ["ev-handbook"],
    });
    expect(sectionStatus["stale-page-derived"]).toEqual({
      status: "withdrawn",
      reason: "record_withdrawn",
      lost: ["belief:page-derived"],
    });
    // Independent support set ["ev-mirror"] survives the withdrawal of
    // ["ev-handbook"], so the section is retained rather than withdrawn.
    expect(sectionStatus["independent"]).toEqual({
      status: "retained",
      reason: "independent_support",
      lost: ["ev-handbook"],
    });
    expect(sectionStatus["equipment"]).toEqual({
      status: "retained",
      reason: "unaffected",
      lost: [],
    });

    // Replacement ids do not prop up old support by themselves.
    const explicitReplacement = baseFixture({
      mutation: {
        id: "mutation:correction-2",
        kind: "correction",
        scopeId: SCOPE,
        withdrawnIds: ["ev-handbook"],
        replacementIds: ["ev-equipment"],
      },
      dependencies: [],
    });
    const replacementPreview = projectImpactPreview(explicitReplacement);
    expect(
      replacementPreview.sections.withdrawn.find((s) => s.sectionKey === "quoted")?.status,
    ).toBe("withdrawn");

    const ruleStatus = new Map(
      preview.skills.retained
        .concat(preview.skills.withdrawn)
        .map((rule) => [`${rule.slug}:${rule.beliefId}`, rule]),
    );
    expect(ruleStatus.get("workshop-skill:belief:handbook")?.reason).toBe("record_withdrawn");
    expect(ruleStatus.get("workshop-skill:belief:rule-quoted")?.reason).toBe(
      "support_withdrawn",
    );
    expect(ruleStatus.get("workshop-skill:belief:equipment")?.status).toBe("retained");
    expect(ruleStatus.get("workshop-skill:belief:rule-independent")?.reason).toBe(
      "independent_support",
    );
    expect(ruleStatus.get("workshop-skill:belief:rule-combined")?.status).toBe("withdrawn");
    expect(preview.skills.artifacts).toEqual([
      {
        slug: "workshop-skill",
        version: "1.2.0",
        stale: true,
        retainedRules: 2,
        withdrawnRules: 3,
      },
    ]);

    // First read shows only retained guidance, before any cache repair.
    expect(preview.firstRead.visibleSectionKeys).toEqual([
      "workshop#equipment",
      "workshop#independent",
    ]);
    expect(preview.firstRead.suppressedSectionKeys).toEqual([
      "workshop#combined",
      "workshop#handbook",
      "workshop#quoted",
      "workshop#stale-page-derived",
    ]);
    expect(preview.firstRead.visibleSkillRules).toEqual([
      "workshop-skill:belief:equipment",
      "workshop-skill:belief:rule-independent",
    ]);
    expect(preview.firstRead.suppressedSkillRules).toEqual([
      "workshop-skill:belief:handbook",
      "workshop-skill:belief:rule-combined",
      "workshop-skill:belief:rule-quoted",
    ]);
    expect(
      preview.firstRead.visibleSectionKeys.some((key) =>
        preview.firstRead.suppressedSectionKeys.includes(key),
      ),
    ).toBe(false);
    expect(
      preview.firstRead.visibleSkillRules.some((key) =>
        preview.firstRead.suppressedSkillRules.includes(key),
      ),
    ).toBe(false);
  });

  test("handoffs referencing withdrawn support need revalidation", () => {
    const preview = projectImpactPreview(baseFixture());
    expect(preview.handoffs.retained.map((h) => h.id)).toEqual(["handoff:clean"]);
    expect(
      preview.handoffs.needsRevalidation.map((h) => ({ id: h.id, affected: h.affectedIds })),
    ).toEqual([
      { id: "handoff:affected", affected: ["belief:handbook"] },
      { id: "handoff:evidence", affected: ["ev-handbook"] },
      { id: "handoff:transitive", affected: ["belief:mid"] },
    ]);
  });

  test("requires every id in a default support set and tracks all-lost alternatives", () => {
    const preview = projectImpactPreview(
      baseFixture({
        mutation: {
          kind: "correction",
          scopeId: SCOPE,
          withdrawnIds: ["ev-handbook", "ev-mirror"],
        },
        dependencies: [],
        sections: [
          {
            pageSlug: "workshop",
            sectionKey: "all-required",
            beliefId: "belief:all-required",
            derivedFromIds: ["ev-handbook", "ev-mirror"],
          },
          {
            pageSlug: "workshop",
            sectionKey: "all-alternatives-lost",
            beliefId: "belief:all-alt",
            supportSets: [["ev-handbook"], ["ev-mirror"]],
          },
          {
            pageSlug: "workshop",
            sectionKey: "survives",
            beliefId: "belief:survives",
            supportSets: [["ev-handbook"], ["ev-mirror"], ["ev-safe"]],
          },
        ],
        skills: [],
        handoffs: [],
      }),
    );
    expect(preview.sections.withdrawn.map((s) => s.sectionKey)).toEqual([
      "all-alternatives-lost",
      "all-required",
    ]);
    const survives = preview.sections.retained.find((s) => s.sectionKey === "survives");
    expect(survives?.reason).toBe("independent_support");
    expect(survives?.survivingSupportSets).toBe(1);
    expect(survives?.supportSetCount).toBe(3);
  });

  test("mutation kinds carry separate labels, confirmations and effects", () => {
    const previews = IMPACT_MUTATION_KINDS.map((kind) =>
      projectImpactPreview(
        baseFixture({
          mutation: {
            kind,
            scopeId: SCOPE,
            withdrawnIds: ["ev-handbook"],
          },
          dependencies: [],
          sections: [],
          skills: [],
          handoffs: [],
        }),
      ),
    );
    const labels = previews.map((p) => p.mutation.labelKey);
    const confirmations = previews.map((p) => p.mutation.confirmationKey);
    const effects = previews.map((p) => p.mutation.effect);
    expect(new Set(labels).size).toBe(IMPACT_MUTATION_KINDS.length);
    expect(new Set(confirmations).size).toBe(IMPACT_MUTATION_KINDS.length);
    expect(new Set(effects).size).toBe(IMPACT_MUTATION_KINDS.length);
    for (const preview of previews) {
      const meta = IMPACT_MUTATION_METADATA[preview.mutation.kind];
      expect(preview.mutation.labelKey).toBe(meta.labelKey);
      expect(preview.mutation.confirmationKey).toBe(meta.confirmationKey);
      expect(preview.mutation.effect).toBe(meta.effect);
      expect(preview.mutation.requiresConfirmation).toBe(true);
      expect(preview.mutation.localErasure).toBe(
        preview.mutation.kind === "permanent_forget",
      );
    }
    expect(labels).toEqual([
      "impact.kind.correction",
      "impact.kind.expiry",
      "impact.kind.archiving",
      "impact.kind.revocation",
      "impact.kind.permanent_forget",
    ]);
    expect(confirmations).toEqual([
      "impact.confirm.correction",
      "impact.confirm.expiry",
      "impact.confirm.archiving",
      "impact.confirm.revocation",
      "impact.confirm.permanent_forget",
    ]);
    const byKind = Object.fromEntries(
      previews.map((p) => [p.mutation.kind, p.mutation.effect] as const),
    );
    expect(byKind).toEqual({
      correction: "replace",
      expiry: "expire",
      archiving: "archive",
      revocation: "revoke",
      permanent_forget: "forget",
    });
  });

  test("rejects invalid runtime mutation input and scope mismatch", () => {
    expect(() =>
      projectImpactPreview(
        baseFixture({
          mutation: {
            kind: "not-a-kind" as never,
            scopeId: SCOPE,
            withdrawnIds: [],
          },
        }),
      ),
    ).toThrow("unknown mutation kind");
    expect(() =>
      projectImpactPreview(
        baseFixture({
          mutation: {
            kind: "correction",
            scopeId: "scope:other",
            withdrawnIds: [],
          },
        }),
      ),
    ).toThrow("mutation scope");
  });
});

describe("p53 impact projection — copies, erasure and certificates", () => {
  test("separates verified local, acknowledged, unknown and offline copies", () => {
    const input = baseFixture({}, (stateDigest) => [
      { replicaId: "local", role: "local", state: "verified" },
      {
        replicaId: "peer-ack-rev",
        role: "replica",
        state: "acknowledged",
        acknowledgedRevision: REV,
      },
      {
        replicaId: "peer-ack-digest",
        role: "replica",
        state: "acknowledged",
        acknowledgedDigest: stateDigest,
      },
      {
        replicaId: "peer-ack-both",
        role: "replica",
        state: "acknowledged",
        acknowledgedRevision: REV,
        acknowledgedDigest: stateDigest,
      },
      {
        replicaId: "peer-stale-rev",
        role: "replica",
        state: "acknowledged",
        acknowledgedRevision: "rev-6",
        acknowledgedDigest: stateDigest,
      },
      {
        replicaId: "peer-stale-digest",
        role: "replica",
        state: "acknowledged",
        acknowledgedRevision: REV,
        acknowledgedDigest: "0".repeat(64),
      },
      {
        replicaId: "peer-no-token",
        role: "replica",
        state: "acknowledged",
      },
      { replicaId: "peer-unknown", role: "replica", state: "unknown" },
      { replicaId: "peer-offline", role: "replica", state: "offline" },
    ]);
    const preview = projectImpactPreview(input);
    expect(preview.copies.verifiedLocal.map((c) => c.replicaId)).toEqual(["local"]);
    expect(preview.copies.acknowledged.map((c) => c.replicaId)).toEqual([
      "peer-ack-both",
      "peer-ack-digest",
      "peer-ack-rev",
    ]);
    expect(preview.copies.unknown.map((c) => c.replicaId)).toEqual([
      "peer-no-token",
      "peer-stale-digest",
      "peer-stale-rev",
      "peer-unknown",
    ]);
    expect(preview.copies.offline.map((c) => c.replicaId)).toEqual(["peer-offline"]);
    expect(
      preview.copies.unknown.find((c) => c.replicaId === "peer-stale-rev")?.detail,
    ).toBe("stale_acknowledgment");
    expect(
      preview.copies.unknown.find((c) => c.replicaId === "peer-no-token")?.detail,
    ).toBe("replica_unverified");
  });

  test("permanent forget: local certificate does not imply remote erasure", () => {
    const input = baseFixture(
      {
        mutation: {
          id: "mutation:forget-1",
          kind: "permanent_forget",
          scopeId: SCOPE,
          withdrawnIds: ["ev-handbook"],
        },
        deletionCertificate: {
          certificateId: "cert:local-1",
          scopeId: SCOPE,
          valueHash: "a".repeat(64),
        },
      },
      (stateDigest) => [
        { replicaId: "local", role: "local", state: "verified" },
        {
          replicaId: "peer-acked",
          role: "replica",
          state: "acknowledged",
          acknowledgedRevision: REV,
          acknowledgedDigest: stateDigest,
        },
        { replicaId: "peer-offline", role: "replica", state: "offline" },
        { replicaId: "peer-unknown", role: "replica", state: "unknown" },
      ],
    );
    const preview = projectImpactPreview(input);
    expect(preview.mutation.kind).toBe("permanent_forget");
    expect(preview.deletion).toEqual({
      localCertificatePresent: true,
      localCertificateApplies: true,
      localErasureVerified: true,
      remoteErasureClaimed: false,
      remoteErasureNoteKey: "impact.remoteErasure.localCertificateOnly",
    });
    expect(preview.copies.verifiedLocal).toHaveLength(1);
    expect(preview.copies.acknowledged.map((c) => c.replicaId)).toEqual(["peer-acked"]);
    expect(preview.copies.offline.map((c) => c.replicaId)).toEqual(["peer-offline"]);
    expect(preview.copies.unknown.map((c) => c.replicaId)).toEqual(["peer-unknown"]);
    expect(preview.warnings).toContain("impact.warning.remoteCopiesUnconfirmed");
    expect(preview.warnings).toContain("impact.warning.localCertificateOnly");

    // Even when every known replica acknowledged, the local certificate is
    // still not a remote-erasure claim.
    const allAcked = projectImpactPreview(
      baseFixture(
        {
          mutation: {
            kind: "permanent_forget",
            scopeId: SCOPE,
            withdrawnIds: ["ev-handbook"],
          },
          deletionCertificate: { certificateId: "cert:local-2", scopeId: SCOPE },
        },
        (stateDigest) => [
          {
            replicaId: "peer-acked",
            role: "replica",
            state: "acknowledged",
            acknowledgedRevision: REV,
            acknowledgedDigest: stateDigest,
          },
        ],
      ),
    );
    expect(allAcked.deletion.remoteErasureClaimed).toBe(false);
    expect(allAcked.copies.acknowledged).toHaveLength(1);
    expect(allAcked.warnings).toEqual(["impact.warning.localCertificateOnly"]);

    // A certificate for another scope does not verify local erasure here.
    const foreignCert = projectImpactPreview(
      baseFixture({
        mutation: {
          kind: "permanent_forget",
          scopeId: SCOPE,
          withdrawnIds: ["ev-handbook"],
        },
        deletionCertificate: { certificateId: "cert:other", scopeId: "scope:other" },
      }),
    );
    expect(foreignCert.deletion.localCertificatePresent).toBe(true);
    expect(foreignCert.deletion.localCertificateApplies).toBe(false);
    expect(foreignCert.deletion.localErasureVerified).toBe(false);
    expect(foreignCert.deletion.remoteErasureClaimed).toBe(false);

    // Non-forget mutations are not local erasure even if a certificate is passed.
    const correctionCert = projectImpactPreview(
      baseFixture({
        deletionCertificate: { certificateId: "cert:x", scopeId: SCOPE },
      }),
    );
    expect(correctionCert.deletion.localErasureVerified).toBe(false);
  });
});

describe("p53 impact projection — stale previews and purity", () => {
  test("accepts a matching submit-time recheck", () => {
    const input = baseFixture();
    const preview = projectImpactPreview(input);
    const recheck = recheckImpactPreview(preview, input);
    expect(recheck).toEqual({
      ok: true,
      scopeId: SCOPE,
      revision: REV,
      digest: preview.digest,
    });
  });

  test("rejects scope, affected-version, authorization and digest drift", () => {
    const input = baseFixture();
    const preview = projectImpactPreview(input);

    const versionDrift = recheckImpactPreview(preview, {
      ...input,
      revision: "rev-8",
    });
    expect(versionDrift.ok).toBe(false);
    if (!versionDrift.ok) {
      expect(versionDrift.code).toBe("version_mismatch");
      expect(versionDrift.mismatches).toContain("version_mismatch");
    }

    // An affected section's own version changed while the outer revision did not.
    const affectedVersionInput = baseFixture({
      sections: input.sections.map((section) =>
        section.sectionKey === "equipment" ? { ...section, version: 4 } : section,
      ),
    });
    const affectedVersionDrift = recheckImpactPreview(preview, affectedVersionInput);
    expect(affectedVersionDrift.ok).toBe(false);
    if (!affectedVersionDrift.ok) {
      expect(affectedVersionDrift.code).toBe("version_mismatch");
      expect(affectedVersionDrift.mismatches).toContain("version_mismatch");
      expect(affectedVersionDrift.details.join(" ")).toContain("workshop#equipment");
    }

    for (const authorization of [
      { ...AUTH, allowed: false },
      { ...AUTH, principalId: "human:other" },
      { ...AUTH, revision: "policy-4" },
      { ...AUTH, grantId: "grant-43" },
    ]) {
      const drift = recheckImpactPreview(preview, { ...input, authorization });
      expect(drift.ok).toBe(false);
      if (!drift.ok) {
        expect(drift.code).toBe("authorization_mismatch");
        expect(drift.mismatches).toContain("authorization_mismatch");
      }
    }

    const digestDrift = recheckImpactPreview(
      preview,
      baseFixture({
        sections: input.sections.map((section) =>
          section.sectionKey === "quoted"
            ? { ...section, derivedFromIds: ["ev-equipment"] }
            : section,
        ),
      }),
    );
    expect(digestDrift.ok).toBe(false);
    if (!digestDrift.ok) {
      expect(digestDrift.code).toBe("digest_mismatch");
      expect(digestDrift.mismatches).toContain("digest_mismatch");
    }

    const scopeDrift = recheckImpactPreview(preview, {
      ...input,
      scopeId: "scope:other",
      mutation: { ...input.mutation, scopeId: "scope:other" },
      authorization: { ...input.authorization, scopeId: "scope:other" },
    });
    expect(scopeDrift.ok).toBe(false);
    if (!scopeDrift.ok) {
      expect(scopeDrift.code).toBe("scope_mismatch");
      expect(scopeDrift.mismatches).toContain("scope_mismatch");
    }

    // A preview built while unauthorized is rejected even with identical input.
    const unauthorizedInput = baseFixture({
      authorization: { ...AUTH, allowed: false },
    });
    const unauthorizedPreview = projectImpactPreview(unauthorizedInput);
    const unauthorizedRecheck = recheckImpactPreview(unauthorizedPreview, unauthorizedInput);
    expect(unauthorizedRecheck.ok).toBe(false);
    if (!unauthorizedRecheck.ok) {
      expect(unauthorizedRecheck.code).toBe("authorization_mismatch");
    }
  });

  test("is pure: frozen inputs/outputs are not mutated and repeated projections agree", () => {
    const input = deepFreeze(
      baseFixture({}, (stateDigest) => [
        { replicaId: "local", role: "local", state: "verified" },
        {
          replicaId: "peer-acked",
          role: "replica",
          state: "acknowledged",
          acknowledgedRevision: REV,
          acknowledgedDigest: stateDigest,
        },
        { replicaId: "peer-offline", role: "replica", state: "offline" },
      ]),
    );
    const before = JSON.stringify(input);
    const preview = projectImpactPreview(input);
    const after = JSON.stringify(input);
    expect(after).toBe(before);
    expect(preview.mutation.withdrawnIds).not.toBe(input.mutation.withdrawnIds);
    deepFreeze(preview);
    const previewBefore = JSON.stringify(preview);
    const second = projectImpactPreview(input);
    expect(second).toEqual(preview);
    expect(second.digest).toBe(preview.digest);
    const recheck = recheckImpactPreview(preview, input);
    expect(recheck.ok).toBe(true);
    expect(JSON.stringify(input)).toBe(before);
    expect(JSON.stringify(preview)).toBe(previewBefore);
  });

  test("digest is deterministic across record order and changes with support", () => {
    const input = baseFixture();
    const reordered = baseFixture({
      sections: [...input.sections].reverse(),
      skills: [...(input.skills ?? [])].reverse().map((skill) => ({
        ...skill,
        rules: [...skill.rules].reverse(),
      })),
      handoffs: [...(input.handoffs ?? [])].reverse(),
      dependencies: [...(input.dependencies ?? [])].reverse(),
    });
    const preview = projectImpactPreview(input);
    const reorderedPreview = projectImpactPreview(reordered);
    expect(reorderedPreview.digest).toBe(preview.digest);
    expect(reorderedPreview.affectedVersions).toEqual(preview.affectedVersions);
    expect(reorderedPreview.sections.withdrawn).toEqual(preview.sections.withdrawn);

    const changed = projectImpactPreview(
      baseFixture({
        sections: input.sections.map((section) =>
          section.sectionKey === "equipment"
            ? { ...section, derivedFromIds: ["ev-equipment", "ev-extra"] }
            : section,
        ),
      }),
    );
    expect(changed.digest).not.toBe(preview.digest);
    expect(changed.stateDigest).not.toBe(preview.stateDigest);
  });
});
