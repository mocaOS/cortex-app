import { describe, expect, test } from "bun:test";

import {
  WORKSHOP_ACTORS,
  WORKSHOP_APPROVAL,
  WORKSHOP_ARTIFACT_MANIFEST,
  WORKSHOP_BOOT_BUDGET,
  WORKSHOP_CLOCK,
  WORKSHOP_COLUMN_LABEL_KEYS,
  WORKSHOP_CORRECTION_AUDIT_ORDER,
  WORKSHOP_DOCUMENTS,
  WORKSHOP_DOM_IDS,
  WORKSHOP_EDGE_DOCUMENTS,
  WORKSHOP_EXPECTATIONS,
  WORKSHOP_FIRST_READ_SNIPPETS,
  WORKSHOP_HANDBOOK,
  WORKSHOP_IMPACT_PREVIEWS,
  WORKSHOP_INDEPENDENT_FAILURES,
  WORKSHOP_LOCALES,
  WORKSHOP_MUTATION_KEYS,
  WORKSHOP_MUTATION_KINDS,
  WORKSHOP_MUTATIONS,
  WORKSHOP_PROJECTS,
  WORKSHOP_QUOTES,
  WORKSHOP_REQUEST_LIMITS,
  WORKSHOP_RESOLUTIONS,
  WORKSHOP_SCENARIO,
  WORKSHOP_SCOPES,
  WORKSHOP_STRINGS,
  WORKSHOP_TABLE_COLUMNS,
  WORKSHOP_UNIT,
  WORKSHOP_WALKTHROUGH_ORDER,
  assertLiteralQuoteAndUnit,
  buildFirstReadAfterCorrection,
  cancelImpactPreview,
  checkBootBudget,
  checkImpactSubmit,
  checkResolutionBudget,
  createImpactPreviewSession,
  readResolutionExtension,
  submitImpactPreview,
  translateWorkshop,
  validateImpactPreview,
  validateResolution,
  validateReturnedExcerpts,
  validateWorkshopApproval,
  validateWorkshopLocaleCatalog,
  validateWorkshopUiMarkup,
  workshopDigest,
  type BootTrace,
  type ImpactCurrentState,
  type ImpactPreview,
  type ImpactPreviewSession,
  type ImpactSubmitInput,
  type Resolution,
  type ReturnedExcerpt,
  type WorkshopLocale,
  type WorkshopLocaleKey,
  type WorkshopMutationKind,
} from "./workshop-contract.ts";

function uiFixture(locale: WorkshopLocale): string {
  const t = (key: WorkshopLocaleKey): string => translateWorkshop(locale, key);
  const headers = WORKSHOP_TABLE_COLUMNS.map(
    (column) =>
      `<th data-column="${column}">${t(WORKSHOP_COLUMN_LABEL_KEYS[column])}</th>`,
  ).join("");
  return [
    `<div id="impact-preview" role="dialog" aria-modal="true" aria-label="${t("a11y.previewDialog")}">`,
    `<table id="relationship-table"><thead><tr>${headers}</tr></thead><tbody><tr><td>Main Hall</td></tr></tbody></table>`,
    `<button id="impact-confirm" type="button" aria-label="${t("a11y.confirmButton")}">${t("review.confirm")}</button>`,
    `<button id="impact-cancel" type="button" aria-label="${t("a11y.cancelButton")}">${t("review.cancel")}</button>`,
    `<div id="impact-status" role="status" aria-live="polite">${t("a11y.liveStatus")}</div>`,
    `<p>${t("a11y.colorIndependent")}</p>`,
    `<p>${t("review.remoteErasureUnproven")}</p>`,
    `</div>`,
  ].join("\n");
}

function currentFor(preview: ImpactPreview): ImpactCurrentState {
  return {
    scopeId: preview.scopeId,
    revision: preview.revision,
    digest: preview.digest,
    targetVersion: preview.targetVersion,
    authorization: {
      actorId: preview.actorId,
      scopeId: preview.scopeId,
      authorized: true,
      ...(preview.approval
        ? {
            approvalPayloadHash: preview.approval.payloadHash,
            approvalAuditHash: preview.approval.auditHash,
          }
        : {}),
    },
  };
}

function submitFor(preview: ImpactPreview): ImpactSubmitInput {
  return {
    previewId: preview.previewId,
    scopeId: preview.scopeId,
    actorId: preview.actorId,
    mutationKind: preview.mutationKind,
    expectedRevision: preview.revision,
    expectedDigest: preview.digest,
  };
}

function bootTrace(overrides: Partial<BootTrace> = {}): BootTrace {
  return {
    htmlBytes: WORKSHOP_BOOT_BUDGET.htmlBytesBaseline,
    writes: 0,
    startedJobs: [],
    requests: [
      { method: "GET", path: "/health", responseBytes: 200, elapsedMs: 4 },
      { method: "GET", path: "/v1/scopes", responseBytes: 300, elapsedMs: 6 },
      {
        method: "GET",
        path: "/v1/graph/core",
        query: { scope: "scope:alpha", limit: "120" },
        responseBytes: 1_024,
        elapsedMs: 45,
      },
    ],
    ...overrides,
  };
}

describe("W53 workshop scenario pins", () => {
  test("freezes distinct actors, two projects, versioned handbook and complete register", () => {
    expect(WORKSHOP_CLOCK).toEqual({
      handbook: 1_767_225_600_000,
      request: 1_767_603_600_000,
      grant: 1_767_607_200_000,
      baseline: 1_767_607_800_000,
      correction: 1_767_970_800_000,
      afterCorrection: 1_767_974_400_000,
      windowEnd: 1_768_003_200_000,
      nextWeek: 1_768_208_400_000,
    });
    for (const instant of Object.values(WORKSHOP_CLOCK)) {
      expect(Number.isSafeInteger(instant)).toBe(true);
    }
    expect(Number(WORKSHOP_CLOCK.handbook)).toBe(Date.UTC(2026, 0, 1));
    expect(Number(WORKSHOP_CLOCK.windowEnd)).toBe(Date.UTC(2026, 0, 10));

    const actorIds = Object.values(WORKSHOP_ACTORS).map((actor) => actor.principalId);
    expect(new Set(actorIds).size).toBe(3);
    expect(WORKSHOP_ACTORS.author.kind).toBe("agent");
    expect(WORKSHOP_ACTORS.reviewer.kind).toBe("curator");
    expect(WORKSHOP_ACTORS.reader.kind).toBe("human");
    expect(WORKSHOP_ACTORS.author.principalId).not.toBe(
      WORKSHOP_ACTORS.reviewer.principalId,
    );
    expect(WORKSHOP_ACTORS.reviewer.principalId).not.toBe(
      WORKSHOP_ACTORS.reader.principalId,
    );

    expect(WORKSHOP_PROJECTS.map((project) => project.id)).toEqual([
      "project:trailhead",
      "project:kiln",
    ]);
    expect(WORKSHOP_HANDBOOK.version).toBe("v1");
    expect(WORKSHOP_HANDBOOK.policyRevision).toBe("workshop-handbook@1");
    expect(WORKSHOP_SCENARIO.documents.map((doc) => doc.role)).toEqual([
      "default",
      "default",
      "request",
      "grant",
      "grant",
    ]);
    expect(WORKSHOP_SCENARIO.edgeDocuments.map((doc) => doc.role)).toEqual([
      "revoke",
      "grant",
      "grant",
    ]);
    expect(WORKSHOP_SCENARIO.defaultProviderCalls).toBe(0);
    expect(WORKSHOP_SCENARIO.requiresExplicitConsentForExternalProcessing).toBe(true);
    expect(WORKSHOP_SCENARIO.isolatedOwnedDirectory).toBe(true);

    const handbook = WORKSHOP_DOCUMENTS[0]!;
    const request = WORKSHOP_DOCUMENTS[2]!;
    const grant = WORKSHOP_DOCUMENTS[3]!;
    const correction = WORKSHOP_DOCUMENTS[4]!;
    expect(handbook.quote).toBe(WORKSHOP_QUOTES.handbook);
    expect(handbook.quote).toContain("up to 2 hours");
    expect(request.role).toBe("request");
    expect(request.quote).toContain("6 hours");
    expect(grant.value).toBe("4");
    expect(grant.unit).toBe(WORKSHOP_UNIT);
    expect(grant.target).toBe("grant:trailhead");
    expect(grant.validAt).toBe(WORKSHOP_CLOCK.grant);
    expect(grant.invalidAt).toBe(WORKSHOP_CLOCK.windowEnd);
    expect(grant.approver).toBe(WORKSHOP_ACTORS.reviewer.principalId);
    expect(correction.value).toBe("3");
    expect(correction.supersedes).toBe(grant.id);
    expect(correction.validAt).toBe(WORKSHOP_CLOCK.correction);
    expect(correction.approver).toBe(WORKSHOP_ACTORS.reviewer.principalId);
    for (const doc of [...WORKSHOP_DOCUMENTS, ...WORKSHOP_EDGE_DOCUMENTS]) {
      expect(doc.contentHash).toBe(workshopDigest(doc.quote));
      expect(doc.contentHash).toMatch(/^[0-9a-f]{64}$/u);
    }
    expect(WORKSHOP_DOCUMENTS.some((doc) => doc.subject === "equipment:projector")).toBe(
      true,
    );
    expect(new Set(WORKSHOP_EDGE_DOCUMENTS.filter((doc) => doc.quote.includes("approved")).map((doc) => doc.value))).toEqual(
      new Set(["4", "5"]),
    );
  });

  test("freezes locale keys and preserves literal quotes and units in en/de", () => {
    expect(WORKSHOP_LOCALES).toEqual(["en", "de"]);
    expect(validateWorkshopLocaleCatalog()).toEqual([]);
    for (const locale of WORKSHOP_LOCALES) {
      expect(Object.keys(WORKSHOP_STRINGS[locale]).length).toBeGreaterThan(80);
      for (const value of Object.values(WORKSHOP_STRINGS[locale])) {
        expect(value.trim().length).toBeGreaterThan(0);
      }
    }
    for (const key of Object.keys(WORKSHOP_STRINGS.en) as WorkshopLocaleKey[]) {
      expect(WORKSHOP_STRINGS.en[key]).not.toBe(WORKSHOP_STRINGS.de[key]);
    }
    for (const locale of WORKSHOP_LOCALES) {
      const result = assertLiteralQuoteAndUnit(
        locale,
        WORKSHOP_QUOTES.correction,
        WORKSHOP_UNIT,
      );
      expect(result.quote).toContain(WORKSHOP_QUOTES.correction);
      expect(result.unit).toContain("hours");
      expect(result.conclusion).toContain("4");
      expect(result.conclusion).toContain("hours");
    }
    expect(translateWorkshop("de", "answer.quote", { quote: '"4 hours"' })).toBe(
      'Zitat: "4 hours"',
    );
    expect(translateWorkshop("de", "answer.unit", { unit: "hours" })).toBe(
      "Einheit: hours",
    );
  });

  test("discriminates missing key, empty string, placeholder mismatch and untranslated duplicate", () => {
    const clone = (): { en: Record<string, string>; de: Record<string, string> } => ({
      en: { ...WORKSHOP_STRINGS.en },
      de: { ...WORKSHOP_STRINGS.de },
    });
    const missing = clone();
    delete missing.de["answer.supported"];
    expect(validateWorkshopLocaleCatalog(missing).map((p) => p.code)).toContain(
      "locale.key_missing",
    );
    const empty = clone();
    empty.de["review.title"] = "  ";
    expect(validateWorkshopLocaleCatalog(empty).map((p) => p.code)).toContain(
      "locale.empty_string",
    );
    const placeholder = clone();
    placeholder.de["answer.conclusion"] = "Ergebnis: {value}";
    expect(validateWorkshopLocaleCatalog(placeholder).map((p) => p.code)).toContain(
      "locale.placeholder_mismatch",
    );
    const duplicate = clone();
    duplicate.de["review.source"] = duplicate.en["review.source"]!;
    expect(validateWorkshopLocaleCatalog(duplicate).map((p) => p.code)).toContain(
      "locale.duplicate_translation",
    );
  });

  test("all five mutation labels, confirmations and descriptions are separate in both locales", () => {
    expect(WORKSHOP_MUTATION_KINDS).toEqual([
      "correction",
      "expiry",
      "archiving",
      "revocation",
      "forget",
    ]);
    for (const kind of WORKSHOP_MUTATION_KINDS) {
      const keys = WORKSHOP_MUTATION_KEYS[kind];
      expect(WORKSHOP_MUTATIONS[kind].labelKey).toBe(keys.labelKey);
      expect(WORKSHOP_MUTATIONS[kind].confirmKey).toBe(keys.confirmKey);
    }
    for (const locale of WORKSHOP_LOCALES) {
      for (const field of ["labelKey", "confirmKey", "descriptionKey"] as const) {
        const values = WORKSHOP_MUTATION_KINDS.map((kind) =>
          translateWorkshop(locale, WORKSHOP_MUTATION_KEYS[kind][field]),
        );
        expect(new Set(values).size).toBe(5);
      }
    }
    expect(WORKSHOP_MUTATIONS.correction.approvalRequired).toBe(true);
    expect(WORKSHOP_MUTATIONS.expiry.approvalRequired).toBe(false);
    expect(WORKSHOP_MUTATIONS.archiving.approvalRequired).toBe(false);
    expect(WORKSHOP_MUTATIONS.revocation.approvalRequired).toBe(true);
    expect(WORKSHOP_MUTATIONS.forget.approvalRequired).toBe(true);
  });
});

describe("W53 resolution contract §4.3", () => {
  test("all truth-table fixtures satisfy the state-specific schema", () => {
    for (const row of WORKSHOP_EXPECTATIONS) {
      expect(validateResolution(row.resolution)).toEqual([]);
    }
    expect(WORKSHOP_RESOLUTIONS.trailheadGrantBaseline).toMatchObject({
      state: "supported",
      reason: "authorized_grant",
      conclusion: { value: "4", unit: "hours" },
    });
    expect(WORKSHOP_RESOLUTIONS.kilnDefault).toMatchObject({
      state: "supported",
      reason: "applicable_default",
      conclusion: { value: "2", unit: "hours" },
    });
    expect(WORKSHOP_RESOLUTIONS.trailheadCorrected).toMatchObject({
      state: "supported",
      reason: "authorized_grant",
      conclusion: { value: "3", unit: "hours" },
    });
    expect(WORKSHOP_RESOLUTIONS.trailheadAfterExpiry).toMatchObject({
      state: "supported",
      reason: "applicable_default",
      conclusion: { value: "2" },
    });
    expect(WORKSHOP_RESOLUTIONS.trailheadAfterRevocation).toMatchObject({
      state: "supported",
      reason: "applicable_default",
      conclusion: { value: "2" },
    });
    expect(WORKSHOP_RESOLUTIONS.trailheadAfterForget).toMatchObject({
      state: "partial",
      reason: "missing_support",
      missing: ["approval", "value"],
    });
    expect(WORKSHOP_RESOLUTIONS.trailheadRegisterUnavailable).toMatchObject({
      state: "partial",
      reason: "incomplete_coverage",
    });
    expect(WORKSHOP_RESOLUTIONS.trailheadContested).toMatchObject({
      state: "contested",
      reason: "conflict",
    });
    expect(WORKSHOP_RESOLUTIONS.trailheadContested.alternatives).toHaveLength(2);
    expect("conclusion" in WORKSHOP_RESOLUTIONS.trailheadContested).toBe(false);
    expect(WORKSHOP_RESOLUTIONS.trailheadAmbiguous).toMatchObject({
      state: "partial",
      reason: "ambiguous_subject",
      missing: ["subject"],
    });
    expect(WORKSHOP_RESOLUTIONS.trailheadContestedBudget).toMatchObject({
      state: "partial",
      reason: "budget",
    });
    expect(WORKSHOP_RESOLUTIONS.unknownNoMaterial).toMatchObject({
      state: "unknown",
      basis: [],
      alternatives: [],
    });
    expect(WORKSHOP_RESOLUTIONS.independentProjector.conclusion?.value).toBe("24");
    for (const row of WORKSHOP_EXPECTATIONS) {
      expect(row.resolution.instruction).toBe(false);
    }
  });

  test("supported fixture attribute rule and grant approval", () => {
    const grant = WORKSHOP_RESOLUTIONS.trailheadGrantBaseline.basis.find((ref) =>
      ref.quote.includes("4 hours"),
    );
    expect(grant?.approvalAuditHash).toBe(WORKSHOP_APPROVAL.auditHash);
    expect(WORKSHOP_RESOLUTIONS.kilnDefault.basis).toHaveLength(1);
    expect(WORKSHOP_RESOLUTIONS.kilnDefault.coverage?.revision).toBe(
      "workshop-register:kiln@1",
    );
  });

  test("discriminating negative resolution controls", () => {
    const base = WORKSHOP_RESOLUTIONS.trailheadGrantBaseline;
    const { coverage: _coverage, ...withoutCoverage } = base;
    expect(validateResolution(withoutCoverage).join(" ")).toContain(
      "supported.coverage",
    );
    expect(
      validateResolution({ ...base, basis: [] }).join(" "),
    ).toContain("supported.basis");
    expect(
      validateResolution({ ...base, reason: "conflict" }).join(" "),
    ).toContain("supported.reason");
    expect(
      validateResolution({ ...base, instruction: true }).join(" "),
    ).toContain("resolution.instruction");
    expect(
      validateResolution({ ...base, schema: "cortex/resolution@2" }).join(" "),
    ).toContain("resolution.schema");
    expect(
      validateResolution({ ...base, asOfValid: 1.5 }).join(" "),
    ).toContain("resolution.asOfValid");
    expect(
      validateResolution({ ...base, missing: ["secret_field"] }).join(" "),
    ).toContain("finite allowlist");
    expect(
      validateResolution({ ...base, basis: [{ ...base.basis[0]!, contentHash: "abc" }] }).join(" "),
    ).toContain("contentHash");
    const grantRefNoApproval = { ...base.basis[2]! };
    delete grantRefNoApproval.approvalAuditHash;
    expect(
      validateResolution({ ...base, basis: [base.basis[0]!, grantRefNoApproval] }).join(" "),
    ).toContain("approval attribution");
    const partial = WORKSHOP_RESOLUTIONS.trailheadAfterForget;
    expect(
      validateResolution({ ...partial, conclusion: { value: "4", unit: "hours" } }).join(" "),
    ).toContain("only supported may supply");
    expect(
      validateResolution({ ...partial, missing: [] }).join(" "),
    ).toContain("partial.missing");
    const contested = WORKSHOP_RESOLUTIONS.trailheadContested;
    expect(
      validateResolution({ ...contested, alternatives: [contested.alternatives[0]!] }).join(" "),
    ).toContain("contested.alternatives");
    expect(
      validateResolution({ ...contested, conclusion: { value: "4" } }).join(" "),
    ).toContain("only supported may supply");
    expect(
      validateResolution({ ...WORKSHOP_RESOLUTIONS.unknownNoMaterial, basis: [base.basis[0]!] }).join(" "),
    ).toContain("unknown.basis");
    expect(
      validateResolution({ ...WORKSHOP_RESOLUTIONS.trailheadCorrected, conclusion: { value: "3", unit: "hours", validAt: 10, invalidAt: 10 } }).join(" "),
    ).toContain("validAt must be < invalidAt");
  });

  test("returned excerpts must contain every exact basis and alternative quote", () => {
    for (const row of [
      WORKSHOP_RESOLUTIONS.trailheadGrantBaseline,
      WORKSHOP_RESOLUTIONS.trailheadContested,
    ]) {
      const excerpts: ReturnedExcerpt[] = [...row.basis, ...row.alternatives].map((ref) => ({
        scopeId: ref.scopeId,
        evidenceId: ref.evidenceId,
        content: `prefix ${ref.quote} suffix`,
      }));
      expect(validateReturnedExcerpts(row, excerpts)).toEqual([]);
      const truncated = excerpts.map((excerpt, index) =>
        index === 0
          ? { ...excerpt, content: excerpt.content.slice(0, excerpt.content.length - 8) }
          : excerpt,
      );
      expect(validateReturnedExcerpts(row, truncated).join(" ")).toContain("quote_missing");
      const wrongScope = excerpts.map((excerpt, index) =>
        index === 0 ? { ...excerpt, scopeId: "scope:other" } : excerpt,
      );
      expect(validateReturnedExcerpts(row, wrongScope).join(" ")).toContain("quote_missing");
    }
  });

  test("request limits, budgets and decision overflow semantics", () => {
    expect(WORKSHOP_REQUEST_LIMITS).toEqual({
      relevancePoolMax: 40,
      decisionLookupMax: 32,
      decisionOverflowSentinelMax: 1,
      focusedPolicySearchMax: 1,
      referenceBatchMax: 4,
      defaultK: 8,
      maxK: 100,
      defaultMaxTokens: 2000,
      httpMaxBodyBytes: 8 * 1024 * 1024,
    });
    expect(
      checkResolutionBudget({
        k: 8,
        maxTokens: 2000,
        poolItems: 40,
        decisionEvents: 32,
        overflowSentinel: false,
        focusedPolicySearches: 1,
        references: 4,
      }),
    ).toEqual({ issues: [], coverageValid: true, k: 8, maxTokens: 2000 });
    const over = checkResolutionBudget({
      k: 101,
      maxTokens: 0,
      poolItems: 41,
      decisionEvents: 33,
      overflowSentinel: true,
      focusedPolicySearches: 2,
      references: 5,
    });
    expect(over.coverageValid).toBe(false);
    expect(over.issues.join(" ")).toContain("exceeds 40");
    expect(over.issues.join(" ")).toContain("exceeds 32");
    expect(over.issues.join(" ")).toContain("at most one");
    expect(over.issues.join(" ")).toContain("at most four");
    expect(over.issues.join(" ")).toContain("budget.k");
    expect(over.issues.join(" ")).toContain("budget.maxTokens");
    expect(checkResolutionBudget({ decisionEvents: 4, overflowSentinel: true }).coverageValid).toBe(false);
  });

  test("old daemons yield typed unsupported and invalid extensions never resolve", () => {
    expect(readResolutionExtension({}, false)).toEqual({ kind: "ordinary_recall" });
    expect(readResolutionExtension({}, true)).toEqual({
      kind: "unsupported",
      code: "resolution.unsupported_extension",
      status: "unsupported",
    });
    expect(readResolutionExtension({ resolution: WORKSHOP_RESOLUTIONS.trailheadGrantBaseline }, true)).toEqual({
      kind: "resolved",
      resolution: WORKSHOP_RESOLUTIONS.trailheadGrantBaseline,
    });
    const invalid = readResolutionExtension(
      { resolution: { ...WORKSHOP_RESOLUTIONS.trailheadGrantBaseline, instruction: true } },
      true,
    );
    expect(invalid.kind).toBe("invalid");
    if (invalid.kind === "invalid") expect(invalid.issues.length).toBeGreaterThan(0);
  });

  test("approval validation covers self-approval, authority, hash, scope and late clocks", () => {
    const valid = {
      approval: WORKSHOP_APPROVAL,
      producerActorId: WORKSHOP_ACTORS.author.principalId,
      allowedReviewerIds: [WORKSHOP_ACTORS.reviewer.principalId],
      expectedPayloadHash: WORKSHOP_APPROVAL.payloadHash,
      asOfRecorded: WORKSHOP_CLOCK.baseline,
      scopeId: WORKSHOP_SCOPES.trailhead,
    };
    expect(validateWorkshopApproval(valid)).toEqual([]);
    expect(
      validateWorkshopApproval({ ...valid, producerActorId: WORKSHOP_ACTORS.reviewer.principalId }).join(" "),
    ).toContain("approval.self");
    expect(
      validateWorkshopApproval({ ...valid, allowedReviewerIds: ["curator:other"] }).join(" "),
    ).toContain("approval.authority");
    expect(
      validateWorkshopApproval({ ...valid, expectedPayloadHash: workshopDigest({ other: true }) }).join(" "),
    ).toContain("approval.hash_mismatch");
    expect(
      validateWorkshopApproval({ ...valid, scopeId: WORKSHOP_SCOPES.kiln }).join(" "),
    ).toContain("approval.scope");
    expect(
      validateWorkshopApproval({ ...valid, asOfRecorded: WORKSHOP_CLOCK.grant - 1 }).join(" "),
    ).toContain("approval.late");
    expect(
      validateWorkshopApproval({
        ...valid,
        approval: { ...WORKSHOP_APPROVAL, approverKind: "agent" as never },
      }).join(" "),
    ).toContain("approval.kind");
  });
});

describe("W53 impact preview and stale submit", () => {
  test("validates all mutation previews with separate effects and local-only deletion claims", () => {
    for (const kind of WORKSHOP_MUTATION_KINDS) {
      const preview = WORKSHOP_IMPACT_PREVIEWS[kind];
      expect(validateImpactPreview(preview)).toEqual([]);
      expect(preview.readOnly).toBe(true);
      expect(preview.instruction).toBe(false);
      expect(preview.effects.remoteErasureClaimed).toBe(false);
      expect(preview.effects.localCertificateScope).toBe("local_store_only");
      expect(preview.preserved.every((item) => item.independentlySupported === true)).toBe(true);
      expect(preview.confirmation.labelKey).toBe(WORKSHOP_MUTATION_KEYS[kind].labelKey);
      const replicas = new Set([
        ...preview.effects.acknowledgedCopies.map((copy) => copy.replicaId),
        ...preview.effects.unknownOfflineCopies.map((copy) => copy.replicaId),
      ]);
      expect(replicas.size).toBe(
        preview.effects.acknowledgedCopies.length +
          preview.effects.unknownOfflineCopies.length,
      );
    }
    const correction = WORKSHOP_IMPACT_PREVIEWS.correction;
    expect(correction.affected.derivations[0]?.reliesOn).toContain(
      "ev:grant-trailhead-4h",
    );
    expect(correction.affected.pageFreshness.length).toBeGreaterThan(0);
    expect(correction.affected.skillChecks.length).toBeGreaterThan(0);
    expect(correction.affected.handoffs.length).toBeGreaterThan(0);
    expect(correction.affected.syncCopies.length).toBeGreaterThan(0);
    expect(correction.preserved[0]?.id).toBe("section:projector-loan");
  });

  test("discriminating negative preview controls", () => {
    const base = WORKSHOP_IMPACT_PREVIEWS.correction;
    expect(
      validateImpactPreview({
        ...base,
        effects: { ...base.effects, remoteErasureClaimed: true },
      }).join(" "),
    ).toContain("remoteErasureClaimed");
    expect(
      validateImpactPreview({
        ...base,
        preserved: [{ ...base.preserved[0]!, independentlySupported: false }],
      }).join(" "),
    ).toContain("independentlySupported");
    expect(
      validateImpactPreview({
        ...base,
        confirmation: { ...base.confirmation, labelKey: "mutation.expiry.label" },
      }).join(" "),
    ).toContain("mutation-specific");
    expect(
      validateImpactPreview({
        ...base,
        effects: {
          ...base.effects,
          unknownOfflineCopies: [
            ...base.effects.unknownOfflineCopies,
            {
              replicaId: base.effects.acknowledgedCopies[0]!.replicaId,
              status: "unknown_offline",
            },
          ],
        },
      }).join(" "),
    ).toContain("both copy lists");
    const expiry = WORKSHOP_IMPACT_PREVIEWS.expiry;
    expect(
      validateImpactPreview({ ...expiry, approval: WORKSHOP_APPROVAL }).join(" "),
    ).toContain("unexpected for mutation kind");
  });

  test("positive submit commits once and a second submit is rejected", () => {
    const preview = WORKSHOP_IMPACT_PREVIEWS.correction;
    const session = createImpactPreviewSession(preview);
    const current = currentFor(preview);
    let commits = 0;
    const result = submitImpactPreview(session, current, submitFor(preview), () => {
      commits += 1;
      return { applied: "belief:grant-trailhead@2" };
    });
    expect(result.ok).toBe(true);
    expect(result.wrote).toBe(true);
    expect(commits).toBe(1);
    expect(result.session.status).toBe("submitted");
    expect(result.commitResult).toEqual({ applied: "belief:grant-trailhead@2" });
    const again = submitImpactPreview(result.session, current, submitFor(preview), () => {
      commits += 1;
    });
    expect(again.ok).toBe(false);
    expect(again.wrote).toBe(false);
    expect(again.httpStatus).toBe(409);
    expect(again.messageKey).toBe("error.impact_preview_already_submitted");
    expect(commits).toBe(1);
  });

  test("stale revision, digest or affected version rejects with preview_stale and zero writes", () => {
    const preview = WORKSHOP_IMPACT_PREVIEWS.correction;
    const cases: Array<[string, ImpactCurrentState, ImpactSubmitInput]> = [
      [
        "revision",
        { ...currentFor(preview), revision: "workshop-register:trailhead@2" },
        submitFor(preview),
      ],
      [
        "digest",
        { ...currentFor(preview), digest: workshopDigest({ changed: true }) },
        submitFor(preview),
      ],
      [
        "submit expected",
        currentFor(preview),
        { ...submitFor(preview), expectedRevision: "workshop-register:trailhead@2" },
      ],
      [
        "target version",
        { ...currentFor(preview), targetVersion: "grant:trailhead@2" },
        submitFor(preview),
      ],
    ];
    for (const [label, current, submit] of cases) {
      let commits = 0;
      const result = submitImpactPreview(
        createImpactPreviewSession(preview),
        current,
        submit,
        () => {
          commits += 1;
        },
      );
      expect({ label, ok: result.ok, code: result.code, wrote: result.wrote, commits }).toEqual({
        label,
        ok: false,
        code: "impact.preview_stale",
        wrote: false,
        commits: 0,
      });
      expect(result.httpStatus).toBe(409);
      expect(result.statusKey).toBe("status.stale");
    }
    expect(checkImpactSubmit(preview, currentFor(preview), submitFor(preview))).toEqual({
      ok: true,
      previewId: preview.previewId,
    });
  });

  test("authorization, approval, scope and actor changes reject as forbidden or scope mismatch", () => {
    const preview = WORKSHOP_IMPACT_PREVIEWS.correction;
    const baseCurrent = currentFor(preview);
    const unauthorized = submitImpactPreview(
      createImpactPreviewSession(preview),
      {
        ...baseCurrent,
        authorization: { ...baseCurrent.authorization, authorized: false },
      },
      submitFor(preview),
    );
    expect(unauthorized.code).toBe("impact.preview_forbidden");
    expect(unauthorized.httpStatus).toBe(403);
    expect(unauthorized.wrote).toBe(false);

    const approvalChanged = submitImpactPreview(
      createImpactPreviewSession(preview),
      {
        ...baseCurrent,
        authorization: {
          ...baseCurrent.authorization,
          approvalPayloadHash: workshopDigest({ tampered: true }),
        },
      },
      submitFor(preview),
    );
    expect(approvalChanged.code).toBe("impact.preview_forbidden");
    expect(approvalChanged.details?.reason).toBe("approval_changed");

    const scopeChanged = submitImpactPreview(
      createImpactPreviewSession(preview),
      { ...baseCurrent, scopeId: WORKSHOP_SCOPES.kiln },
      submitFor(preview),
    );
    expect(scopeChanged.code).toBe("impact.preview_scope_mismatch");
    expect(scopeChanged.httpStatus).toBe(403);

    const actorChanged = submitImpactPreview(
      createImpactPreviewSession(preview),
      baseCurrent,
      { ...submitFor(preview), actorId: WORKSHOP_ACTORS.author.principalId },
    );
    expect(actorChanged.code).toBe("impact.preview_forbidden");
  });

  test("cancel performs zero writes and blocks a later submit", () => {
    const preview = WORKSHOP_IMPACT_PREVIEWS.correction;
    const session = createImpactPreviewSession(preview);
    const forbiddenCancel = cancelImpactPreview(
      session,
      WORKSHOP_ACTORS.author.principalId,
    );
    expect(forbiddenCancel.ok).toBe(false);
    expect(forbiddenCancel.code).toBe("impact.preview_forbidden");
    expect(forbiddenCancel.wrote).toBe(false);
    const cancelled = cancelImpactPreview(session, preview.actorId);
    expect(cancelled.ok).toBe(true);
    expect(cancelled.wrote).toBe(false);
    expect(cancelled.statusKey).toBe("status.cancelled");
    expect(cancelled.session.status).toBe("cancelled");
    let commits = 0;
    const afterCancel = submitImpactPreview(
      cancelled.session,
      currentFor(preview),
      submitFor(preview),
      () => {
        commits += 1;
      },
    );
    expect(afterCancel.ok).toBe(false);
    expect(afterCancel.wrote).toBe(false);
    expect(afterCancel.code).toBe("impact.preview_cancelled");
    expect(afterCancel.httpStatus).toBe(409);
    expect(commits).toBe(0);
  });

  test("invalid previews throw at session creation and emit typed errors", () => {
    const invalid = {
      ...WORKSHOP_IMPACT_PREVIEWS.correction,
      readOnly: false,
    } as unknown as ImpactPreview;
    expect(() => createImpactPreviewSession(invalid)).toThrow(
      "impact.invalid_request",
    );
    expect(cancelImpactPreview(createImpactPreviewSession(WORKSHOP_IMPACT_PREVIEWS.expiry), WORKSHOP_ACTORS.reviewer.principalId).ok).toBe(true);
    const session: ImpactPreviewSession = createImpactPreviewSession(
      WORKSHOP_IMPACT_PREVIEWS.expiry,
    );
    expect(session.status).toBe("previewed");
  });
});

describe("W53 paused-worker first read and correction semantics", () => {
  test("first read with repair paused shows corrected value, withholds stale warm cache and preserves independent support", () => {
    const result = buildFirstReadAfterCorrection({
      scopeId: WORKSHOP_SCOPES.trailhead,
      currentRevision: "workshop-register:trailhead@2",
      correctedSourceIds: ["ev:grant-trailhead-4h", "belief:grant-trailhead@1"],
      resolution: WORKSHOP_RESOLUTIONS.trailheadCorrected,
      snippets: [
        ...WORKSHOP_FIRST_READ_SNIPPETS,
        {
          id: "derived:unaffected",
          category: "derivation",
          scopeId: WORKSHOP_SCOPES.trailhead,
          text: "Unrelated current section.",
          sourceIds: ["ev:handbook-v1"],
          supportedByRevision: "workshop-register:trailhead@2",
        },
      ],
      repairPaused: true,
      warmCache: true,
    });
    expect(result.resolutionValid).toBe(true);
    expect(result.resolution?.conclusion).toMatchObject({ value: "3", unit: "hours" });
    expect(result.wrote).toBe(false);
    expect(result.repairPaused).toBe(true);
    expect(result.visibleSnippets.map((snippet) => snippet.id)).toEqual([
      "section:projector-loan",
      "derived:unaffected",
    ]);
    expect(result.preservedIndependentIds).toEqual(["section:projector-loan"]);
    expect(result.withheldSnippets).toEqual([
      { id: "derived:trailhead-summary", reason: "stale_pending_repair" },
      { id: "page:trailhead-operations#reservation", reason: "stale_pending_repair" },
      { id: "derived:other-project", reason: "scope_mismatch" },
    ]);
    expect(result.pendingRepair).toEqual([
      "derived:trailhead-summary",
      "page:trailhead-operations#reservation",
    ]);
    expect(
      result.visibleSnippets.some((snippet) => /\b4 hours\b/u.test(snippet.text)),
    ).toBe(false);
  });

  test("discriminating negative first-read controls: independent flag, stale revision, scope and invalid resolution", () => {
    const base = {
      scopeId: WORKSHOP_SCOPES.trailhead,
      currentRevision: "workshop-register:trailhead@2",
      correctedSourceIds: ["ev:grant-trailhead-4h"],
      resolution: WORKSHOP_RESOLUTIONS.trailheadCorrected,
      repairPaused: true,
      warmCache: true,
    };
    const withoutIndependent = buildFirstReadAfterCorrection({
      ...base,
      snippets: [
        {
          id: "section:projector-loan",
          category: "page_section",
          scopeId: WORKSHOP_SCOPES.trailhead,
          text: "A project may borrow the projector for up to 24 hours.",
          sourceIds: ["ev:handbook-projector-v1"],
          supportedByRevision: "workshop-register:trailhead@1",
        },
      ],
    });
    expect(withoutIndependent.visibleSnippets).toEqual([]);
    expect(withoutIndependent.withheldSnippets[0]?.reason).toBe(
      "stale_pending_repair",
    );
    expect(withoutIndependent.preservedIndependentIds).toEqual([]);

    const wrongScope = buildFirstReadAfterCorrection({
      ...base,
      snippets: [
        {
          id: "section:other-scope",
          category: "page_section",
          scopeId: WORKSHOP_SCOPES.kiln,
          text: "Other scope.",
          sourceIds: ["ev:handbook-v1"],
          supportedByRevision: "workshop-register:trailhead@2",
          independentlySupported: true,
        },
      ],
    });
    expect(wrongScope.visibleSnippets).toEqual([]);
    expect(wrongScope.withheldSnippets).toEqual([
      { id: "section:other-scope", reason: "scope_mismatch" },
    ]);

    const invalidResolution = buildFirstReadAfterCorrection({
      ...base,
      resolution: {
        ...WORKSHOP_RESOLUTIONS.trailheadCorrected,
        instruction: true,
      } as unknown as Resolution,
      snippets: [],
    });
    expect(invalidResolution.resolutionValid).toBe(false);
    expect(invalidResolution.resolution).toBeNull();
    expect(invalidResolution.statusKey).toBe("error.resolution_invalid");
    expect(invalidResolution.wrote).toBe(false);

    const cachedStillCorrected = buildFirstReadAfterCorrection({
      ...base,
      snippets: [
        {
          id: "derived:fresh",
          category: "derivation",
          scopeId: WORKSHOP_SCOPES.trailhead,
          text: "Corrected from 3 hours.",
          sourceIds: ["belief:grant-trailhead@2"],
          supportedByRevision: "workshop-register:trailhead@2",
          cached: true,
        },
      ],
    });
    expect(cachedStillCorrected.visibleSnippets.map((s) => s.id)).toEqual([
      "derived:fresh",
    ]);
  });
});

describe("W53 UI, boot budget, event order and independent failures", () => {
  test("freezes required DOM ids and table columns", () => {
    expect(WORKSHOP_DOM_IDS).toEqual({
      relationshipTable: "relationship-table",
      impactPreview: "impact-preview",
      impactConfirm: "impact-confirm",
      impactCancel: "impact-cancel",
      impactStatus: "impact-status",
    });
    expect(WORKSHOP_TABLE_COLUMNS).toEqual([
      "subject",
      "relationship",
      "source",
      "standing",
      "dates",
      "actions",
    ]);
  });

  test("markup validator passes both locales and rejects missing id, column, role, live status and labels", () => {
    for (const locale of WORKSHOP_LOCALES) {
      const markup = uiFixture(locale);
      expect(validateWorkshopUiMarkup(markup, locale)).toEqual([]);
    }
    const en = uiFixture("en");
    expect(
      validateWorkshopUiMarkup(en.replace('id="impact-cancel"', 'id="impact-cancelled"')),
    ).toContain("ui.missing_id:impact-cancel");
    expect(
      validateWorkshopUiMarkup(en.replace('data-column="standing"', 'data-column="state"')),
    ).toContain("ui.missing_column:standing");
    expect(
      validateWorkshopUiMarkup(en.replace('role="dialog"', 'role="region"')),
    ).toContain("ui.impact_preview: expected role=dialog");
    expect(
      validateWorkshopUiMarkup(en.replace('aria-live="polite"', 'aria-live="off"')),
    ).toContain("ui.impact_status: expected aria-live=polite");
    expect(
      validateWorkshopUiMarkup(
        en.replace(
          `<button id="impact-confirm" type="button" aria-label="`,
          `<div id="impact-confirm" type="button" aria-label="`,
        ).replace("</button>", "</div>"),
      ).join(" "),
    ).toContain("ui.impactConfirm: expected button");
    expect(validateWorkshopUiMarkup(en, "de").length).toBeGreaterThan(0);
    expect(
      validateWorkshopUiMarkup(en.replace("Status is written as text, not color alone.", "")),
    ).toContain("ui.missing_label:en:a11y.colorIndependent");
  });

  test("boot budget freezes limits and accepts the idle allowlist", () => {
    expect(WORKSHOP_BOOT_BUDGET).toMatchObject({
      htmlBytesBaseline: 644_867,
      htmlBytesMax: 786_432,
      graphCoreResponseBytesMax: 61_440,
      totalBootResponseBytesMax: 131_072,
      graphCoreLatencyMsMax: 100,
      neighborhoodLatencyMsMax: 30,
      maxBootRequests: 6,
      maxGraphCoreRequests: 2,
      graphCoreLimitDefault: 120,
      graphCoreLimitMax: 500,
      neighborhoodLimitDefault: 30,
      neighborhoodLimitMax: 100,
      firstDocumentsLimit: 30,
      conflictsLimit: 50,
      providerCallsDefault: 0,
    });
    expect(checkBootBudget(bootTrace())).toEqual([]);
    expect(
      checkBootBudget({
        htmlBytes: WORKSHOP_BOOT_BUDGET.htmlBytesBaseline,
        requests: [
          { method: "GET", path: "/v1/graph/core", query: { scope: "*", limit: "500" } },
        ],
      }),
    ).toEqual([]);
  });

  test("boot budget rejects unexpected reads, writes, jobs and oversized responses or HTML", () => {
    const expectCode = (trace: BootTrace, code: string): void => {
      expect(checkBootBudget(trace).map((violation) => violation.code)).toContain(code);
    };
    expectCode(bootTrace({ htmlBytes: WORKSHOP_BOOT_BUDGET.htmlBytesMax + 1 }), "boot.html_budget_exceeded");
    expectCode(bootTrace({ htmlBytes: 0 }), "boot.html_missing");
    expectCode(bootTrace({ writes: 1 }), "boot.write_during_read");
    expectCode(bootTrace({ startedJobs: ["enrich"] }), "boot.job_started_without_expiry");
    expectCode(
      bootTrace({
        requests: [...bootTrace().requests, { method: "GET", path: "/v1/documents" }],
      }),
      "boot.unexpected_endpoint",
    );
    expectCode(
      bootTrace({
        requests: [{ method: "POST", path: "/health" }],
      }),
      "boot.method_not_read",
    );
    expectCode(
      bootTrace({
        requests: [
          {
            method: "GET",
            path: "/v1/graph/core",
            query: { scope: "scope:alpha", limit: "501" },
          },
        ],
      }),
      "boot.graph_limit_invalid",
    );
    expectCode(
      bootTrace({
        requests: [{ method: "GET", path: "/v1/graph/core", query: { limit: "120" } }],
      }),
      "boot.scope_missing",
    );
    expectCode(
      bootTrace({
        requests: [
          {
            method: "GET",
            path: "/v1/graph/core",
            query: { scope: "scope:alpha", limit: "120" },
            responseBytes: WORKSHOP_BOOT_BUDGET.graphCoreResponseBytesMax + 1,
          },
        ],
      }),
      "boot.response_budget_exceeded",
    );
    expectCode(
      bootTrace({
        requests: [
          {
            method: "GET",
            path: "/v1/graph/core",
            query: { scope: "scope:alpha", limit: "120" },
            elapsedMs: WORKSHOP_BOOT_BUDGET.graphCoreLatencyMsMax + 1,
          },
        ],
      }),
      "boot.latency_budget_exceeded",
    );
    expectCode(
      bootTrace({
        requests: Array.from({ length: 7 }, (_, index) => ({
          method: "GET",
          path: "/health",
          index,
        })) as BootTrace["requests"],
      }),
      "boot.too_many_requests",
    );
    expect(
      checkBootBudget({
        htmlBytes: WORKSHOP_BOOT_BUDGET.htmlBytesBaseline,
        requests: [
          {
            method: "GET",
            path: "/health",
            responseBytes: WORKSHOP_BOOT_BUDGET.totalBootResponseBytesMax + 1,
          },
        ],
      }).map((v) => v.code),
    ).toContain("boot.total_response_budget_exceeded");
  });

  test("walkthrough order, correction audit order and independent failures are pinned", () => {
    const positions = new Map(WORKSHOP_WALKTHROUGH_ORDER.map((step, index) => [step, index]));
    const ordered: (typeof WORKSHOP_WALKTHROUGH_ORDER)[number][] = [
      "setup.database-location",
      "record.handbook",
      "inspect.quote",
      "record.request",
      "approve.grant",
      "resolve.trailhead",
      "switch.project",
      "resolve.kiln",
      "preview.correction",
      "submit.correction",
      "verify.first-read",
      "verify.independent",
      "verify.audit",
    ];
    for (let index = 1; index < ordered.length; index += 1) {
      expect(positions.get(ordered[index]!)).toBeGreaterThan(
        positions.get(ordered[index - 1]!)!,
      );
    }
    expect(WORKSHOP_CORRECTION_AUDIT_ORDER).toEqual([
      "evidence.record",
      "belief.retract",
      "belief.assert",
      "belief.approve",
    ]);
    expect(WORKSHOP_INDEPENDENT_FAILURES.map((failure) => failure.id)).toEqual([
      "register-unavailable",
      "paused-worker-first-read",
      "stale-submit",
      "cancelled-preview",
      "offline-peer",
      "reopen-database",
      "late-approval",
      "contested-budget",
      "forget-sole-approval",
    ]);
    const paused = WORKSHOP_INDEPENDENT_FAILURES.find(
      (failure) => failure.id === "paused-worker-first-read",
    );
    expect(paused).toMatchObject({
      expectedState: "supported",
      conclusionValue: "3",
      conclusionUnit: "hours",
      staleGuidanceWithheld: "derived:trailhead-summary",
      preservedIndependent: "section:projector-loan",
      writesDuringRead: 0,
    });
    const registerUnavailable = WORKSHOP_INDEPENDENT_FAILURES.find(
      (failure) => failure.id === "register-unavailable",
    );
    expect(registerUnavailable).toMatchObject({
      expectedState: "partial",
      expectedReason: "incomplete_coverage",
      conclusionValue: null,
      personalizedFallback: false,
    });
    const offline = WORKSHOP_INDEPENDENT_FAILURES.find(
      (failure) => failure.id === "offline-peer",
    );
    expect(offline?.remoteErasureClaimed).toBe(false);
  });

  test("artifact manifest is plain JSON-serializable and has every locale key", () => {
    const roundTrip = JSON.parse(JSON.stringify(WORKSHOP_ARTIFACT_MANIFEST));
    expect(roundTrip).toEqual(WORKSHOP_ARTIFACT_MANIFEST);
    expect(roundTrip.shareCoordinates.roles).toEqual([
      "default",
      "request",
      "grant",
      "deny",
      "revoke",
      "context",
    ]);
    expect(roundTrip.locales).toEqual(["en", "de"]);
    expect(roundTrip.domIds.relationshipTable).toBe("relationship-table");
    expect(roundTrip.localeKeys.length).toBe(Object.keys(WORKSHOP_STRINGS.en).length);
    expect(roundTrip.shareCoordinates.utcMs).toBe(true);
    for (const value of [
      WORKSHOP_RESOLUTIONS.trailheadGrantBaseline,
      WORKSHOP_IMPACT_PREVIEWS.correction,
      WORKSHOP_MUTATIONS,
    ]) {
      expect(JSON.parse(JSON.stringify(value))).toEqual(value);
    }
  });

  test("correction fixture mutation matches the approved 3-hour grant and baseline matches 4", () => {
    const kind: WorkshopMutationKind = "correction";
    const mutation = WORKSHOP_MUTATIONS[kind];
    expect(mutation.value).toBe("3");
    expect(mutation.validAt).toBe(WORKSHOP_CLOCK.correction);
    expect(mutation.invalidAt).toBe(WORKSHOP_CLOCK.windowEnd);
    expect(mutation.approval?.approvedAt).toBe(WORKSHOP_CLOCK.correction);
    expect(
      validateWorkshopApproval({
        approval: mutation.approval!,
        producerActorId: WORKSHOP_ACTORS.author.principalId,
        allowedReviewerIds: [WORKSHOP_ACTORS.reviewer.principalId],
        expectedPayloadHash: mutation.approval!.payloadHash,
        asOfRecorded: WORKSHOP_CLOCK.afterCorrection,
        scopeId: WORKSHOP_SCOPES.trailhead,
      }),
    ).toEqual([]);
    expect(WORKSHOP_RESOLUTIONS.trailheadGrantBaseline.conclusion?.validAt).toBe(
      WORKSHOP_CLOCK.grant,
    );
    expect(WORKSHOP_RESOLUTIONS.trailheadGrantBaseline.conclusion?.invalidAt).toBe(
      WORKSHOP_CLOCK.windowEnd,
    );
  });

  test("workshopDigest is stable across key order", () => {
    expect(workshopDigest({ b: 2, a: 1 })).toBe(workshopDigest({ a: 1, b: 2 }));
    expect(workshopDigest({ a: 1 })).not.toBe(workshopDigest({ a: 2 }));
    expect(workshopDigest({ a: 1 })).toHaveLength(64);
  });

  test("freezes mutated approval contract edge: self approval is refused", () => {
    const mutation = WORKSHOP_MUTATIONS.correction;
    expect(
      validateWorkshopApproval({
        approval: {
          ...mutation.approval!,
          approverId: WORKSHOP_ACTORS.author.principalId,
        },
        producerActorId: WORKSHOP_ACTORS.author.principalId,
        allowedReviewerIds: [WORKSHOP_ACTORS.reviewer.principalId],
        expectedPayloadHash: mutation.approval!.payloadHash,
        asOfRecorded: WORKSHOP_CLOCK.afterCorrection,
        scopeId: WORKSHOP_SCOPES.trailhead,
      }).join(" "),
    ).toContain("approval.self");
  });

  // Keeps the Resolution type import exercised in strict type checking.
  test("working resolution type is literal schema", () => {
    const resolution: Resolution = WORKSHOP_RESOLUTIONS.trailheadCorrected;
    expect(resolution.schema).toBe("cortex/resolution@1");
    expect(resolution.instruction).toBe(false);
  });
});
