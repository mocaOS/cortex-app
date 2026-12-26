/**
 * Independent positive control for the mounted EN/DE Inspector review,
 * consent and deletion-notice routes.
 *
 * Imports only the frozen p75-mounted-review contract symbols. Exercises:
 *   - GET /ui/review, /ui/consent and /ui/deletion-notice in both EN and DE,
 *   - non-mutating responses with accessible landmarks and preview digest,
 *   - keyboard-reachable consent controls,
 *   - POST /ui/consent grant then revoke with matching preview digests,
 *   - persisted consent state and updated digests after each authorized action.
 */

import { describe, expect, test } from "bun:test";

import {
  P75_MOUNTED_REVIEW_SCHEMA,
  computeConsentPreviewDigest,
  createMountedAccessibleReviewRouter,
  type MountedConsentState,
  type MountedReviewActionInput,
  type MountedReviewHttpResult,
  type MountedReviewPath,
} from "../src/p75-mounted-review.ts";

const REVIEW_PATHS: readonly MountedReviewPath[] = [
  "/ui/review",
  "/ui/consent",
  "/ui/deletion-notice",
];

const LOCALES = ["en", "de"] as const;

const INITIAL = {
  scopeId: "scope:p75-positive-control",
  subjectLabel: "Ada Lovelace",
  captureConsent: false,
  modelEgressConsent: false,
} as const;

function createRouter() {
  return createMountedAccessibleReviewRouter({ ...INITIAL });
}

function idsOf(html: string): string[] {
  return [...html.matchAll(/\sid=["']([^"']+)["']/gu)].map((match) => match[1] ?? "");
}

function assertAriaReferencesResolve(html: string): void {
  const ids = new Set(idsOf(html));
  for (const match of html.matchAll(/\saria-(?:labelledby|describedby)="([^"]+)"/gu)) {
    for (const ref of (match[1] ?? "").split(/\s+/u).filter(Boolean)) {
      expect(ids.has(ref)).toBe(true);
    }
  }
}

function assertNoPositiveTabindex(html: string): void {
  for (const match of html.matchAll(/\btabindex=["']([^"']+)["']/gu)) {
    const value = Number.parseInt(match[1] ?? "", 10);
    if (Number.isFinite(value)) {
      expect(value).toBeLessThanOrEqual(0);
    }
  }
}

function assertAccessibleHtml(html: string, locale: (typeof LOCALES)[number]): void {
  expect(html.length).toBeGreaterThan(0);
  expect(html).toMatch(/<(?:!doctype\s+html|html|main|section|article|form)\b/iu);
  expect(html).toMatch(/\brole=["'][^"']+["']/iu);
  expect(html).toMatch(
    /\baria-(?:labelledby|label|describedby|live|atomic|pressed|controls|current)=["'][^"']+["']/iu,
  );
  expect(html).toMatch(/<h[1-3]\b/iu);
  expect(html).toMatch(new RegExp(`\\blang=["']${locale}(?:[-_][A-Za-z]+)?["']`, "iu"));
  assertAriaReferencesResolve(html);
  assertNoPositiveTabindex(html);
}

function assertHttpOk(result: MountedReviewHttpResult, mutated: boolean): void {
  expect(result.status).toBe(200);
  expect(result.mutated).toBe(mutated);
  expect(result.errorCode).toBeUndefined();
  expect(typeof result.body).toBe("string");
  expect(result.contentType.toLowerCase()).toContain("text/html");
}

function assertDigestMatchesState(state: MountedConsentState): void {
  expect(typeof state.previewDigest).toBe("string");
  expect(state.previewDigest.length).toBeGreaterThan(0);
  expect(state.previewDigest).toBe(computeConsentPreviewDigest(state));
  expect(typeof state.updatedAt).toBe("string");
  expect(state.updatedAt.length).toBeGreaterThan(0);
}

describe("frozen contract surface", () => {
  test("schema constant and preview digest helper are deterministic", () => {
    expect(P75_MOUNTED_REVIEW_SCHEMA).toBe("cortex/p75-mounted-review@1");

    const base = {
      scopeId: INITIAL.scopeId,
      captureConsent: false,
      modelEgressConsent: false,
    };
    const digest = computeConsentPreviewDigest(base);
    expect(digest.length).toBeGreaterThan(0);
    expect(computeConsentPreviewDigest({ ...base })).toBe(digest);
    expect(computeConsentPreviewDigest({ ...base, captureConsent: true })).not.toBe(digest);
    expect(computeConsentPreviewDigest({ ...base, modelEgressConsent: true })).not.toBe(digest);
    expect(computeConsentPreviewDigest({ ...base, scopeId: "scope:other-subject" })).not.toBe(digest);
  });
});

describe("mounted GET review, consent and deletion-notice routes", () => {
  for (const path of REVIEW_PATHS) {
    test(`GET ${path} returns accessible EN and DE HTML with the preview digest`, () => {
      const router = createRouter();
      const before = router.getState();
      const rendered = new Map<(typeof LOCALES)[number], MountedReviewHttpResult>();

      for (const locale of LOCALES) {
        const request: MountedReviewActionInput = { path, method: "GET", locale };
        const result = router.handle(request);
        rendered.set(locale, result);

        assertHttpOk(result, false);
        expect(result.state.scopeId).toBe(INITIAL.scopeId);
        assertDigestMatchesState(result.state);
        expect(result.body).toContain(result.state.previewDigest);
        assertAccessibleHtml(result.body, locale);
      }

      expect(rendered.get("en")?.body).not.toBe(rendered.get("de")?.body);

      const after = router.getState();
      expect(after.scopeId).toBe(before.scopeId);
      expect(after.captureConsent).toBe(before.captureConsent);
      expect(after.modelEgressConsent).toBe(before.modelEgressConsent);
      expect(after.previewDigest).toBe(before.previewDigest);
    });
  }

  test("GET /ui/consent exposes keyboard-operable native consent controls", () => {
    const router = createRouter();
    const result = router.handle({ path: "/ui/consent", method: "GET", locale: "en" });

    assertHttpOk(result, false);
    assertAccessibleHtml(result.body, "en");
    expect(result.body).toMatch(/<form\b/iu);
    expect(result.body).toMatch(/<(?:button|input)\b/iu);

    const buttons = [...result.body.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/giu)];
    expect(buttons.length).toBeGreaterThanOrEqual(2);
    for (const match of buttons) {
      const attributes = match[1] ?? "";
      const label = (match[2] ?? "").replace(/<[^>]+>/gu, " ").replace(/\s+/gu, " ").trim();
      const hasAriaLabel = /\baria-label=["'][^"']+["']/iu.test(attributes);
      expect(hasAriaLabel || label.length > 0).toBe(true);
    }
  });
});

describe("mounted POST /ui/consent authorized correction flow", () => {
  test("grant then revoke with matching preview digests mutates state and advances the digest", () => {
    const router = createRouter();
    const initial = router.getState();
    expect(initial.scopeId).toBe(INITIAL.scopeId);
    expect(initial.captureConsent).toBe(false);
    expect(initial.modelEgressConsent).toBe(false);
    assertDigestMatchesState(initial);
    const initialDigest = initial.previewDigest;

    const preview = router.handle({ path: "/ui/consent", method: "GET", locale: "en" });
    assertHttpOk(preview, false);
    expect(preview.body).toContain(initialDigest);

    const grantRequest: MountedReviewActionInput = {
      path: "/ui/consent",
      method: "POST",
      locale: "en",
      body: {
        scopeId: INITIAL.scopeId,
        action: "grant",
        previewDigest: initialDigest,
        captureConsent: true,
        modelEgressConsent: true,
      },
    };
    const granted = router.handle(grantRequest);
    assertHttpOk(granted, true);
    expect(granted.state.scopeId).toBe(INITIAL.scopeId);
    expect(granted.state.captureConsent).toBe(true);
    expect(granted.state.modelEgressConsent).toBe(true);
    expect(granted.state.previewDigest).not.toBe(initialDigest);
    assertDigestMatchesState(granted.state);
    expect(router.getState()).toEqual(granted.state);

    const grantedDigest = granted.state.previewDigest;
    const afterGrant = router.handle({ path: "/ui/consent", method: "GET", locale: "en" });
    assertHttpOk(afterGrant, false);
    expect(afterGrant.state.captureConsent).toBe(true);
    expect(afterGrant.state.modelEgressConsent).toBe(true);
    expect(afterGrant.state.previewDigest).toBe(grantedDigest);
    expect(afterGrant.body).toContain(grantedDigest);

    const revokeRequest: MountedReviewActionInput = {
      path: "/ui/consent",
      method: "POST",
      locale: "en",
      body: {
        scopeId: INITIAL.scopeId,
        action: "revoke",
        previewDigest: grantedDigest,
        captureConsent: false,
        modelEgressConsent: false,
      },
    };
    const revoked = router.handle(revokeRequest);
    assertHttpOk(revoked, true);
    expect(revoked.state.scopeId).toBe(INITIAL.scopeId);
    expect(revoked.state.captureConsent).toBe(false);
    expect(revoked.state.modelEgressConsent).toBe(false);
    expect(revoked.state.previewDigest).not.toBe(grantedDigest);
    expect(revoked.state.previewDigest).toBe(initialDigest);
    assertDigestMatchesState(revoked.state);
    expect(router.getState()).toEqual(revoked.state);

    const afterRevoke = router.handle({ path: "/ui/consent", method: "GET", locale: "de" });
    assertHttpOk(afterRevoke, false);
    expect(afterRevoke.state.captureConsent).toBe(false);
    expect(afterRevoke.state.modelEgressConsent).toBe(false);
    expect(afterRevoke.state.previewDigest).toBe(revoked.state.previewDigest);
    expect(afterRevoke.body).toContain(revoked.state.previewDigest);
    assertAccessibleHtml(afterRevoke.body, "de");
  });
});
