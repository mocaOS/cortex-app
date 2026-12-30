/**
 * Mounted EN/DE Inspector review, consent and deletion-scope routes.
 * Exercises the real p71 accessible renderers, preview-digest guards,
 * fail-closed stale previews and zero-state-change refusal.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  P75_MOUNTED_REVIEW_SCHEMA,
  computeConsentPreviewDigest,
  createMountedAccessibleReviewRouter,
  type MountedConsentState,
  type MountedReviewActionInput,
  type MountedReviewPath,
} from "../src/p75-mounted-review.ts";

function idsOf(html: string): string[] {
  return [...html.matchAll(/\sid="([^"]+)"/gu)].map((match) => match[1] ?? "");
}

function assertUniqueIds(html: string): void {
  const ids = idsOf(html);
  const duplicates = ids.filter((id, index) => ids.indexOf(id) !== index);
  expect(duplicates).toEqual([]);
}

function assertKeyboardControls(html: string, digest: string): void {
  expect(html).toContain(`value="${digest}"`);
  expect(html).toContain('name="previewDigest"');
  expect(html).toMatch(/<(?:a|button)\b/u);
  for (const match of html.matchAll(/\btabindex="([^"]+)"/gu)) {
    const value = Number.parseInt(match[1] ?? "", 10);
    expect(value).toBeLessThanOrEqual(0);
  }
}

function createRouter(overrides: Partial<Parameters<typeof createMountedAccessibleReviewRouter>[0]> = {}) {
  return createMountedAccessibleReviewRouter({
    scopeId: "scope:personal",
    subjectLabel: "Ada Lovelace",
    ...overrides,
  });
}

describe("schema and preview digest", () => {
  test("schema constant and deterministic canonical SHA-256 hex digest", () => {
    expect(P75_MOUNTED_REVIEW_SCHEMA).toBe("cortex/p75-mounted-review@1");
    const input = {
      scopeId: "scope:personal",
      captureConsent: false,
      modelEgressConsent: true,
    };
    const digest = computeConsentPreviewDigest(input);
    expect(digest).toMatch(/^[0-9a-f]{64}$/u);
    expect(computeConsentPreviewDigest({ ...input })).toBe(digest);
    expect(computeConsentPreviewDigest({ ...input, scopeId: "scope:other" })).not.toBe(digest);
    expect(computeConsentPreviewDigest({ ...input, captureConsent: true })).not.toBe(digest);
    expect(computeConsentPreviewDigest({ ...input, modelEgressConsent: false })).not.toBe(digest);
  });

  test("router initial state carries the canonical preview digest and safe defaults", () => {
    const router = createRouter();
    const state = router.getState();
    expect(state.scopeId).toBe("scope:personal");
    expect(state.locale).toBe("en");
    expect(state.captureConsent).toBe(false);
    expect(state.modelEgressConsent).toBe(false);
    expect(state.previewDigest).toBe(
      computeConsentPreviewDigest({
        scopeId: "scope:personal",
        captureConsent: false,
        modelEgressConsent: false,
      }),
    );
    expect(Number.isNaN(Date.parse(state.updatedAt))).toBe(false);
    // getState returns a defensive copy.
    state.captureConsent = true;
    expect(router.getState().captureConsent).toBe(false);
  });
});

describe("GET mounted EN/DE routes", () => {
  test("review route renders real accessible subject view in EN and DE", () => {
    const router = createRouter();
    const { previewDigest } = router.getState();

    const en = router.handle({ path: "/ui/review", method: "GET", locale: "en" });
    expect(en.status).toBe(200);
    expect(en.contentType).toBe("text/html; charset=utf-8");
    expect(en.mutated).toBe(false);
    expect(en.state.previewDigest).toBe(previewDigest);
    expect(en.body).toContain('lang="en"');
    expect(en.body).toContain("What is known about you");
    expect(en.body).toContain("Ada Lovelace");
    expect(en.body).toContain(previewDigest);
    expect(en.body).toContain('data-p71="subject-knowledge"');
    expect(en.body).toContain('role="region"');
    expect(en.body).toContain("<details");
    assertKeyboardControls(en.body, previewDigest);
    assertUniqueIds(en.body);

    const de = router.handle({ path: "/ui/review", method: "GET", locale: "de-DE" });
    expect(de.status).toBe(200);
    expect(de.contentType).toBe("text/html; charset=utf-8");
    expect(de.mutated).toBe(false);
    expect(de.state.locale).toBe("de");
    expect(de.body).toContain('lang="de"');
    expect(de.body).toContain("Was über Sie bekannt ist");
    expect(de.body).toContain("Ada Lovelace");
    expect(de.body).toContain(previewDigest);
    expect(de.body).toContain('data-p71="subject-knowledge"');
    expect(de.body).not.toContain("What is known about you");
    assertKeyboardControls(de.body, previewDigest);
    assertUniqueIds(de.body);
  });

  test("consent route renders real accessible consent controls in EN and DE", () => {
    const router = createRouter({ captureConsent: true });
    const { previewDigest } = router.getState();

    const en = router.handle({ path: "/ui/consent", method: "GET", locale: "en" });
    expect(en.status).toBe(200);
    expect(en.contentType).toBe("text/html; charset=utf-8");
    expect(en.mutated).toBe(false);
    expect(en.body).toContain('lang="en"');
    expect(en.body).toContain("Model consent");
    expect(en.body).toContain('data-p71="model-consent"');
    expect(en.body).toContain(">Grant</button>");
    expect(en.body).toContain(">Keep local</button>");
    expect(en.body).toContain(">Withdraw</button>");
    expect(en.body).toContain('value="preview"');
    expect(en.body).toContain('value="refuse"');
    expect(en.body).toContain(previewDigest);
    assertKeyboardControls(en.body, previewDigest);
    assertUniqueIds(en.body);

    const de = router.handle({ path: "/ui/consent", method: "GET", locale: "de" });
    expect(de.status).toBe(200);
    expect(de.mutated).toBe(false);
    expect(de.body).toContain('lang="de"');
    expect(de.body).toContain("Zustimmung für Modelle");
    expect(de.body).toContain(">Erlauben</button>");
    expect(de.body).toContain(">Nur lokal</button>");
    expect(de.body).toContain(">Widerrufen</button>");
    expect(de.body).toContain(previewDigest);
    expect(de.body).toContain('data-p71="model-consent"');
    expect(de.body).not.toContain("Model consent");
    assertKeyboardControls(de.body, previewDigest);
    assertUniqueIds(de.body);
  });

  test("deletion notice route renders local-only and offline-copy warning in EN and DE", () => {
    const router = createRouter();
    const { previewDigest } = router.getState();

    const en = router.handle({ path: "/ui/deletion-notice", method: "GET", locale: "en" });
    expect(en.status).toBe(200);
    expect(en.contentType).toBe("text/html; charset=utf-8");
    expect(en.mutated).toBe(false);
    expect(en.body).toContain('lang="en"');
    expect(en.body).toContain("What deletion covers");
    expect(en.body).toContain("Offline replicas and backups");
    expect(en.body).toContain("Local only");
    expect(en.body).toContain('data-p71="deletion-scope"');
    expect(en.body).toContain("scope:personal");
    expect(en.body).toContain(previewDigest);
    assertKeyboardControls(en.body, previewDigest);
    assertUniqueIds(en.body);

    const de = router.handle({ path: "/ui/deletion-notice", method: "GET", locale: "de" });
    expect(de.status).toBe(200);
    expect(de.mutated).toBe(false);
    expect(de.body).toContain('lang="de"');
    expect(de.body).toContain("Was eine Löschung umfasst");
    expect(de.body).toContain("Offline-Replikate und Sicherungen");
    expect(de.body).toContain("Nur lokal");
    expect(de.body).toContain(previewDigest);
    expect(de.body).not.toContain("What deletion covers");
    assertKeyboardControls(de.body, previewDigest);
    assertUniqueIds(de.body);
  });

  test("escapes subject label and scope id in rendered HTML", () => {
    const router = createMountedAccessibleReviewRouter({
      scopeId: 'scope:"><svg onload=1>',
      subjectLabel: '<script>alert("x")</script>',
    });
    const res = router.handle({ path: "/ui/review", method: "GET", locale: "de" });
    expect(res.status).toBe(200);
    expect(res.body).not.toContain("<script>");
    expect(res.body).not.toContain("<svg onload");
    expect(res.body).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
    assertUniqueIds(res.body);
  });
});

describe("POST /ui/consent preview, refuse and guarded mutations", () => {
  test("preview returns current state with digest and does not mutate", () => {
    const router = createRouter();
    const before = router.getState();
    const res = router.handle({
      path: "/ui/consent",
      method: "POST",
      locale: "de",
      body: { scopeId: before.scopeId, action: "preview", previewDigest: before.previewDigest },
    });
    expect(res.status).toBe(200);
    expect(res.contentType).toBe("text/html; charset=utf-8");
    expect(res.mutated).toBe(false);
    expect(res.errorCode).toBeUndefined();
    expect(res.state.previewDigest).toBe(before.previewDigest);
    expect(res.state.captureConsent).toBe(before.captureConsent);
    expect(res.state.modelEgressConsent).toBe(before.modelEgressConsent);
    expect(res.state.updatedAt).toBe(before.updatedAt);
    expect(res.body).toContain(before.previewDigest);
    expect(res.body).toContain('lang="de"');
    expect(res.body).toContain('data-p71="model-consent"');
    assertUniqueIds(res.body);
  });

  test("refuse requires a current previewDigest and leaves an already-refused state unchanged", () => {
    const router = createRouter();
    const before = router.getState();
    const stale = router.handle({
      path: "/ui/consent",
      method: "POST",
      locale: "de",
      body: {
        scopeId: before.scopeId,
        action: "refuse",
        previewDigest: "0".repeat(64),
      },
    });
    expect(stale.status).toBe(409);
    expect(stale.mutated).toBe(false);
    expect(stale.errorCode).toBe("stale_preview_digest");
    expect(stale.state).toEqual(before);
    expect(router.getState()).toEqual(before);

    const missing = router.handle({
      path: "/ui/consent",
      method: "POST",
      body: { action: "refuse" },
    });
    expect(missing.status).toBe(409);
    expect(missing.mutated).toBe(false);
    expect(missing.errorCode).toBe("stale_preview_digest");
    expect(missing.state).toEqual(before);
    expect(router.getState()).toEqual(before);

    const valid = router.handle({
      path: "/ui/consent",
      method: "POST",
      locale: "de",
      body: {
        scopeId: before.scopeId,
        action: "refuse",
        previewDigest: before.previewDigest,
      },
    });
    expect(valid.status).toBe(200);
    expect(valid.mutated).toBe(false);
    expect(valid.errorCode).toBeUndefined();
    expect(valid.state).toEqual(before);
    expect(router.getState()).toEqual(before);
    expect(valid.body).toContain(before.previewDigest);
    expect(valid.body).toContain('lang="de"');
  });

  test("refuse persists false/false and advances the digest when consent was granted", () => {
    const router = createRouter();
    const initial = router.getState();
    const grant = router.handle({
      path: "/ui/consent",
      method: "POST",
      body: { scopeId: initial.scopeId, action: "grant", previewDigest: initial.previewDigest },
    });
    expect(grant.status).toBe(200);
    expect(grant.mutated).toBe(true);
    const refused = router.handle({
      path: "/ui/consent",
      method: "POST",
      body: {
        scopeId: initial.scopeId,
        action: "refuse",
        previewDigest: grant.state.previewDigest,
      },
    });
    expect(refused.status).toBe(200);
    expect(refused.mutated).toBe(true);
    expect(refused.state.captureConsent).toBe(false);
    expect(refused.state.modelEgressConsent).toBe(false);
    expect(refused.state.previewDigest).toBe(initial.previewDigest);
    expect(refused.state.updatedAt).not.toBe(grant.state.updatedAt);
    expect(router.getState()).toEqual(refused.state);
  });

  test("missing or stale preview digest fails closed with 409 stale_preview_digest", () => {
    const router = createRouter();
    const before = router.getState();

    const missing = router.handle({
      path: "/ui/consent",
      method: "POST",
      body: { scopeId: before.scopeId, action: "grant", captureConsent: true },
    });
    expect(missing.status).toBe(409);
    expect(missing.mutated).toBe(false);
    expect(missing.errorCode).toBe("stale_preview_digest");
    expect(missing.state).toEqual(before);
    expect(missing.body).toContain("stale_preview_digest");
    expect(router.getState()).toEqual(before);

    const stale = router.handle({
      path: "/ui/consent",
      method: "POST",
      body: {
        scopeId: before.scopeId,
        action: "revoke",
        previewDigest: "f".repeat(64),
        modelEgressConsent: true,
      },
    });
    expect(stale.status).toBe(409);
    expect(stale.mutated).toBe(false);
    expect(stale.errorCode).toBe("stale_preview_digest");
    expect(stale.state).toEqual(before);
    expect(router.getState()).toEqual(before);
  });

  test("matching preview digest applies explicit grant and revoke, recomputes digest and requires fresh preview", () => {
    const router = createRouter();
    const initial = router.getState();

    const grant = router.handle({
      path: "/ui/consent",
      method: "POST",
      locale: "en",
      body: {
        scopeId: initial.scopeId,
        action: "grant",
        previewDigest: initial.previewDigest,
        captureConsent: true,
        modelEgressConsent: true,
      },
    });
    expect(grant.status).toBe(200);
    expect(grant.mutated).toBe(true);
    expect(grant.errorCode).toBeUndefined();
    expect(grant.state.captureConsent).toBe(true);
    expect(grant.state.modelEgressConsent).toBe(true);
    expect(grant.state.previewDigest).toBe(
      computeConsentPreviewDigest({
        scopeId: initial.scopeId,
        captureConsent: true,
        modelEgressConsent: true,
      }),
    );
    expect(grant.state.previewDigest).not.toBe(initial.previewDigest);
    expect(grant.state.updatedAt).not.toBe(initial.updatedAt);
    expect(grant.body).toContain(grant.state.previewDigest);
    expect(grant.body).toContain("Granted");
    expect(router.getState()).toEqual(grant.state);
    assertUniqueIds(grant.body);

    // Old digest is now stale for revoke.
    const staleRevoke = router.handle({
      path: "/ui/consent",
      method: "POST",
      body: {
        scopeId: initial.scopeId,
        action: "revoke",
        previewDigest: initial.previewDigest,
        modelEgressConsent: false,
      },
    });
    expect(staleRevoke.status).toBe(409);
    expect(staleRevoke.mutated).toBe(false);
    expect(staleRevoke.errorCode).toBe("stale_preview_digest");
    expect(staleRevoke.state).toEqual(grant.state);

    const revoke = router.handle({
      path: "/ui/consent",
      method: "POST",
      locale: "de",
      body: {
        scopeId: initial.scopeId,
        action: "revoke",
        previewDigest: grant.state.previewDigest,
        captureConsent: false,
        modelEgressConsent: false,
      },
    });
    expect(revoke.status).toBe(200);
    expect(revoke.mutated).toBe(true);
    expect(revoke.state.captureConsent).toBe(false);
    expect(revoke.state.modelEgressConsent).toBe(false);
    expect(revoke.state.locale).toBe("de");
    expect(revoke.state.previewDigest).toBe(initial.previewDigest);
    expect(revoke.body).toContain('lang="de"');
    expect(revoke.body).toContain("Widerrufen");
    expect(revoke.body).toContain(revoke.state.previewDigest);
    expect(router.getState()).toEqual(revoke.state);
  });

  test("grant/revoke without explicit booleans still apply an explicit update", () => {
    const router = createRouter();
    const initial = router.getState();
    const grant = router.handle({
      path: "/ui/consent",
      method: "POST",
      body: { action: "grant", previewDigest: initial.previewDigest },
    });
    expect(grant.status).toBe(200);
    expect(grant.mutated).toBe(true);
    expect(grant.state.captureConsent).toBe(true);
    expect(grant.state.modelEgressConsent).toBe(true);
    const revoke = router.handle({
      path: "/ui/consent",
      method: "POST",
      body: { action: "revoke", previewDigest: grant.state.previewDigest },
    });
    expect(revoke.status).toBe(200);
    expect(revoke.mutated).toBe(true);
    expect(revoke.state.captureConsent).toBe(false);
    expect(revoke.state.modelEgressConsent).toBe(false);
  });
});

describe("route and method errors", () => {
  test("unknown route returns 404 unknown_route without mutation", () => {
    const router = createRouter();
    const before = router.getState();
    const res = router.handle({
      path: "/ui/unknown" as MountedReviewPath,
      method: "GET",
    } as MountedReviewActionInput);
    expect(res.status).toBe(404);
    expect(res.errorCode).toBe("unknown_route");
    expect(res.mutated).toBe(false);
    expect(res.state).toEqual(before);
    expect(res.body).toContain("unknown_route");
  });

  test("disallowed methods return 405 method_not_allowed without mutation", () => {
    const router = createRouter();
    const before = router.getState();
    const cases: MountedReviewActionInput[] = [
      { path: "/ui/review", method: "POST" },
      { path: "/ui/deletion-notice", method: "POST" },
      { path: "/ui/consent", method: "PUT" as MountedReviewActionInput["method"] },
    ];
    for (const req of cases) {
      const res = router.handle(req);
      expect(res.status).toBe(405);
      expect(res.errorCode).toBe("method_not_allowed");
      expect(res.mutated).toBe(false);
      expect(res.state).toEqual(before);
    }
    expect(router.getState()).toEqual(before);
  });

  test("unknown or missing consent action returns 400 invalid_action without mutation", () => {
    const router = createRouter();
    const before = router.getState();
    for (const body of [{}, { action: "delete" }, { action: null }]) {
      const res = router.handle({
        path: "/ui/consent",
        method: "POST",
        body: body as MountedReviewActionInput["body"],
      });
      expect(res.status).toBe(400);
      expect(res.errorCode).toBe("invalid_action");
      expect(res.mutated).toBe(false);
      expect(res.state).toEqual(before);
    }
    expect(router.getState()).toEqual(before);
  });
});

describe("source hygiene", () => {
  test("mounted router module uses no environment variables and calls the real p71 renderers", () => {
    const source = readFileSync(
      new URL("../src/p75-mounted-review.ts", import.meta.url),
      "utf8",
    );
    expect(source).not.toContain(["process", "env"].join("."));
    expect(source).toContain("renderSubjectKnowledgeView");
    expect(source).toContain("renderModelConsentPanel");
    expect(source).toContain("renderDeletionScopeNotice");
  });
});
