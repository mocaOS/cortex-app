import { describe, expect, test } from "bun:test";

import { renderInspectorHtml } from "../../../apps/inspector/src/index.ts";
import { DELETION_CERT_REPLICA_LIMITATIONS_NOTE } from "../../../packages/core/src/deletion-cert.ts";
import {
  WORKSHOP_ACTORS,
  WORKSHOP_BOOT_BUDGET,
  WORKSHOP_CLOCK,
  WORKSHOP_DOCUMENTS,
  WORKSHOP_FIRST_READ_SNIPPETS,
  WORKSHOP_IMPACT_PREVIEWS,
  WORKSHOP_LOCALES,
  WORKSHOP_QUOTES,
  WORKSHOP_RESOLUTIONS,
  WORKSHOP_SCENARIO,
  WORKSHOP_SCOPES,
  WORKSHOP_UNIT,
  assertLiteralQuoteAndUnit,
  buildFirstReadAfterCorrection,
  cancelImpactPreview,
  checkBootBudget,
  createImpactPreviewSession,
  submitImpactPreview,
  translateWorkshop,
  validateImpactPreview,
  validateResolution,
  validateReturnedExcerpts,
  validateWorkshopLocaleCatalog,
  type BootTrace,
  type ImpactCurrentState,
  type ImpactSubmitInput,
} from "../../../packages/cli/test/workshop-contract.ts";

function currentForCorrection(): ImpactCurrentState {
  const preview = WORKSHOP_IMPACT_PREVIEWS.correction;
  return {
    scopeId: preview.scopeId,
    revision: preview.revision,
    digest: preview.digest,
    targetVersion: preview.targetVersion,
    authorization: {
      actorId: preview.actorId,
      scopeId: preview.scopeId,
      authorized: true,
      approvalPayloadHash: preview.approval?.payloadHash ?? "",
      approvalAuditHash: preview.approval?.auditHash ?? "",
    },
  };
}

function submitForCorrection(): ImpactSubmitInput {
  const preview = WORKSHOP_IMPACT_PREVIEWS.correction;
  return {
    previewId: preview.previewId,
    scopeId: preview.scopeId,
    actorId: preview.actorId,
    mutationKind: preview.mutationKind,
    expectedRevision: preview.revision,
    expectedDigest: preview.digest,
  };
}

describe("W53 contract e2e seams (pure doubles, no DB/network)", () => {
  test("self-contained Inspector stays within the frozen boot HTML and request budget", () => {
    const html = renderInspectorHtml({ nonce: "wave53-fixed-nonce" });
    const htmlBytes = new TextEncoder().encode(html).length;
    expect(htmlBytes).toBeGreaterThan(0);
    expect(htmlBytes).toBeLessThanOrEqual(WORKSHOP_BOOT_BUDGET.htmlBytesMax);
    expect(htmlBytes).toBeGreaterThanOrEqual(WORKSHOP_BOOT_BUDGET.htmlBytesBaseline);
    expect(/<script[^>]+\bsrc=/iu.test(html)).toBe(false);
    expect(html).toContain("<style");
    expect(html).toContain('id="graph-canvas"');
    expect(renderInspectorHtml({ nonce: "wave53-fixed-nonce" })).toBe(html);

    const trace: BootTrace = {
      htmlBytes,
      writes: 0,
      startedJobs: [],
      requests: [
        { method: "GET", path: "/health", responseBytes: 180, elapsedMs: 5 },
        { method: "GET", path: "/v1/scopes", responseBytes: 260, elapsedMs: 7 },
        {
          method: "GET",
          path: "/v1/graph/core",
          query: { scope: "scope:alpha", limit: "120" },
          responseBytes: 2_048,
          elapsedMs: 48,
        },
      ],
    };
    expect(checkBootBudget(trace)).toEqual([]);

    const docsActivation = {
      ...trace,
      requests: [...trace.requests, { method: "GET", path: "/v1/documents" }],
    };
    expect(checkBootBudget(docsActivation).map((v) => v.code)).toContain(
      "boot.unexpected_endpoint",
    );
    const unboundedGraph = {
      ...trace,
      requests: [...trace.requests, { method: "GET", path: "/v1/graph" }],
    };
    expect(checkBootBudget(unboundedGraph).map((v) => v.code)).toContain(
      "boot.unexpected_endpoint",
    );
  });

  test("correction journey: stale submit rejects, cancel writes zero, commit once, paused first read is fresh", () => {
    const preview = WORKSHOP_IMPACT_PREVIEWS.correction;
    expect(validateImpactPreview(preview)).toEqual([]);
    const current = currentForCorrection();
    const submit = submitForCorrection();

    let commits = 0;
    const stale = submitImpactPreview(
      createImpactPreviewSession(preview),
      { ...current, revision: "workshop-register:trailhead@2" },
      submit,
      () => {
        commits += 1;
      },
    );
    expect(stale.ok).toBe(false);
    expect(stale.code).toBe("impact.preview_stale");
    expect(stale.wrote).toBe(false);
    expect(stale.commitResult).toBeUndefined();
    expect(commits).toBe(0);

    const cancelled = cancelImpactPreview(
      createImpactPreviewSession(preview),
      WORKSHOP_ACTORS.reviewer.principalId,
    );
    expect(cancelled.ok).toBe(true);
    expect(cancelled.wrote).toBe(false);
    const afterCancel = submitImpactPreview(cancelled.session, current, submit, () => {
      commits += 1;
    });
    expect(afterCancel.code).toBe("impact.preview_cancelled");
    expect(afterCancel.wrote).toBe(false);
    expect(commits).toBe(0);

    const submitted = submitImpactPreview(
      createImpactPreviewSession(preview),
      current,
      submit,
      () => {
        commits += 1;
        return "governed:committed";
      },
    );
    expect(submitted.ok).toBe(true);
    expect(submitted.wrote).toBe(true);
    expect(submitted.commitResult).toBe("governed:committed");
    expect(commits).toBe(1);

    const firstRead = buildFirstReadAfterCorrection({
      scopeId: WORKSHOP_SCOPES.trailhead,
      currentRevision: "workshop-register:trailhead@2",
      correctedSourceIds: ["ev:grant-trailhead-4h", "belief:grant-trailhead@1"],
      resolution: WORKSHOP_RESOLUTIONS.trailheadCorrected,
      snippets: WORKSHOP_FIRST_READ_SNIPPETS,
      repairPaused: true,
      warmCache: true,
    });
    expect(firstRead.wrote).toBe(false);
    expect(firstRead.resolutionValid).toBe(true);
    expect(firstRead.resolution?.conclusion).toMatchObject({ value: "3", unit: WORKSHOP_UNIT });
    expect(firstRead.visibleSnippets.map((s) => s.id)).toEqual(["section:projector-loan"]);
    expect(firstRead.withheldSnippets).toEqual([
      { id: "derived:trailhead-summary", reason: "stale_pending_repair" },
      { id: "page:trailhead-operations#reservation", reason: "stale_pending_repair" },
      { id: "derived:other-project", reason: "scope_mismatch" },
    ]);
    expect(firstRead.preservedIndependentIds).toEqual(["section:projector-loan"]);
    expect(firstRead.visibleSnippets.some((s) => /\b4 hours\b/u.test(s.text))).toBe(false);

    const corrected = WORKSHOP_RESOLUTIONS.trailheadCorrected;
    expect(validateResolution(corrected)).toEqual([]);
    const excerpts = corrected.basis.map((ref) => ({
      scopeId: ref.scopeId,
      evidenceId: ref.evidenceId,
      content: `... ${ref.quote} ...`,
    }));
    expect(validateReturnedExcerpts(corrected, excerpts)).toEqual([]);
    expect(
      validateReturnedExcerpts(
        corrected,
        excerpts.map((excerpt) => ({ ...excerpt, content: "wrong quote" })),
      ).length,
    ).toBeGreaterThan(0);
    expect(validateResolution(WORKSHOP_RESOLUTIONS.independentProjector)).toEqual([]);
  });

  test("both locales render labels while literal quotes and units stay untouched", () => {
    expect(validateWorkshopLocaleCatalog()).toEqual([]);
    for (const locale of WORKSHOP_LOCALES) {
      const translated = assertLiteralQuoteAndUnit(
        locale,
        WORKSHOP_QUOTES.correction,
        WORKSHOP_UNIT,
      );
      expect(translated.quote).toContain(WORKSHOP_QUOTES.correction);
      expect(translated.unit).toContain("hours");
      expect(translateWorkshop(locale, "review.relationshipTable")).not.toBe(
        translateWorkshop(locale === "en" ? "de" : "en", "review.relationshipTable"),
      );
      expect(translateWorkshop(locale, "answer.conclusion", { value: "3", unit: "hours" })).toContain(
        "3 hours",
      );
    }
    // Locale is display-only: the resolution payload is unchanged.
    const before = JSON.stringify(WORKSHOP_RESOLUTIONS.trailheadCorrected);
    translateWorkshop("de", "answer.conclusion", { value: "3", unit: "hours" });
    expect(JSON.stringify(WORKSHOP_RESOLUTIONS.trailheadCorrected)).toBe(before);
  });

  test("scenario fixture is plain JSON and local deletion text never claims remote erasure", () => {
    const scenario = JSON.parse(JSON.stringify(WORKSHOP_SCENARIO));
    expect(scenario).toEqual(WORKSHOP_SCENARIO);
    expect(scenario.defaultProviderCalls).toBe(0);
    expect(scenario.documents.map((doc: { role: string }) => doc.role)).toContain("grant");
    expect(scenario.documents.map((doc: { role: string }) => doc.role)).toContain("request");
    expect(scenario.clock.correction).toBe(WORKSHOP_CLOCK.correction);
    expect(WORKSHOP_DOCUMENTS.some((doc) => doc.subject === "equipment:projector")).toBe(true);

    expect(DELETION_CERT_REPLICA_LIMITATIONS_NOTE).toContain("local store");
    expect(DELETION_CERT_REPLICA_LIMITATIONS_NOTE).toContain("cannot prove erasure");
    expect(DELETION_CERT_REPLICA_LIMITATIONS_NOTE).toContain("replicas");
    for (const preview of Object.values(WORKSHOP_IMPACT_PREVIEWS)) {
      expect(preview.effects.remoteErasureClaimed).toBe(false);
      expect(preview.effects.localCertificateScope).toBe("local_store_only");
    }
  });
});
