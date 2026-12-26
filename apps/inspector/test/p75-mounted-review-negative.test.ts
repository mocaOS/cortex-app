/**
 * p75-32 — independent negative/failure controls for the mounted accessible
 * Inspector review and consent router. This suite consumes only the frozen
 * symbols exported by `../src/p75-mounted-review.ts`.
 */

import { describe, expect, test } from "bun:test";
import {
  P75_MOUNTED_REVIEW_SCHEMA,
  computeConsentPreviewDigest,
  createMountedAccessibleReviewRouter,
  type MountedConsentState,
  type MountedReviewActionInput,
  type MountedReviewPath,
} from "../src/p75-mounted-review.ts";

function snapshot(state: MountedConsentState): MountedConsentState {
  return { ...state };
}

describe("p75 mounted review negative controls", () => {
  test("frozen schema identifier is exported", () => {
    expect(P75_MOUNTED_REVIEW_SCHEMA).toBe("cortex/p75-mounted-review@1");
  });

  test("POST /ui/consent rejects stale or wrong previewDigest with 409 and leaves state unchanged", () => {
    const router = createMountedAccessibleReviewRouter({
      scopeId: "scope:p75-32-stale",
      subjectLabel: "Ada Lovelace",
      captureConsent: false,
      modelEgressConsent: false,
    });
    const before = snapshot(router.getState());

    const staleDigestFromDifferentState = computeConsentPreviewDigest({
      scopeId: before.scopeId,
      captureConsent: true,
      modelEgressConsent: false,
    });
    expect(staleDigestFromDifferentState).not.toBe(before.previewDigest);

    const staleDigests = [
      "definitely-wrong-preview-digest",
      staleDigestFromDifferentState,
    ];

    for (const previewDigest of staleDigests) {
      const result = router.handle({
        path: "/ui/consent",
        method: "POST",
        body: {
          scopeId: before.scopeId,
          action: "grant",
          captureConsent: true,
          modelEgressConsent: true,
          previewDigest,
        },
      });

      expect(result.status).toBe(409);
      expect(result.mutated).toBe(false);
      expect(result.errorCode).toBe("stale_preview_digest");
      expect(result.state).toEqual(before);
      expect(router.getState()).toEqual(before);
      expect(router.getState().captureConsent).toBe(false);
      expect(router.getState().modelEgressConsent).toBe(false);
    }
  });

  test("action refuse reports mutated false and persists both consent flags as false", () => {
    const router = createMountedAccessibleReviewRouter({
      scopeId: "scope:p75-32-refuse",
      subjectLabel: "Grace Hopper",
      captureConsent: false,
      modelEgressConsent: false,
    });
    const before = snapshot(router.getState());

    const result = router.handle({
      path: "/ui/consent",
      method: "POST",
      body: {
        scopeId: before.scopeId,
        action: "refuse",
        previewDigest: before.previewDigest,
      },
    });

    expect(result.mutated).toBe(false);
    expect(result.state.captureConsent).toBe(false);
    expect(result.state.modelEgressConsent).toBe(false);
    expect(result.state).toEqual(before);
    expect(router.getState()).toEqual(before);
    expect(router.getState().captureConsent).toBe(false);
    expect(router.getState().modelEgressConsent).toBe(false);

    const defaultRouter = createMountedAccessibleReviewRouter({
      scopeId: "scope:p75-32-refuse-defaults",
      subjectLabel: "Grace Hopper",
    });
    const defaultBefore = snapshot(defaultRouter.getState());
    const defaultResult = defaultRouter.handle({
      path: "/ui/consent",
      method: "POST",
      body: {
        scopeId: defaultBefore.scopeId,
        action: "refuse",
        previewDigest: defaultBefore.previewDigest,
      },
    });

    expect(defaultResult.mutated).toBe(false);
    expect(defaultResult.state.captureConsent).toBe(false);
    expect(defaultResult.state.modelEgressConsent).toBe(false);
    expect(defaultRouter.getState().captureConsent).toBe(false);
    expect(defaultRouter.getState().modelEgressConsent).toBe(false);
  });

  test("unknown routes return 404 and invalid methods return 405 without mutation", () => {
    const router = createMountedAccessibleReviewRouter({
      scopeId: "scope:p75-32-http",
      subjectLabel: "Katherine Johnson",
      captureConsent: false,
      modelEgressConsent: false,
    });
    const before = snapshot(router.getState());

    const unknownRoute = router.handle({
      path: "/ui/not-a-route" as unknown as MountedReviewPath,
      method: "GET",
    });
    expect(unknownRoute.status).toBe(404);
    expect(unknownRoute.mutated).toBe(false);
    expect(unknownRoute.errorCode).toBe("unknown_route");
    expect(unknownRoute.state).toEqual(before);
    expect(router.getState()).toEqual(before);

    const invalidMethod = router.handle({
      path: "/ui/consent",
      method: "PUT" as unknown as MountedReviewActionInput["method"],
      body: {
        scopeId: before.scopeId,
        action: "grant",
        captureConsent: true,
        modelEgressConsent: true,
        previewDigest: before.previewDigest,
      },
    });
    expect(invalidMethod.status).toBe(405);
    expect(invalidMethod.mutated).toBe(false);
    expect(invalidMethod.errorCode).toBe("method_not_allowed");
    expect(invalidMethod.state).toEqual(before);
    expect(router.getState()).toEqual(before);
  });
});
