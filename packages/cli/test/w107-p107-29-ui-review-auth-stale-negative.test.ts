/** Wave 107 p107-29 lane 5 negative controls: /ui/review auth, scope, and stale selection. */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ApiKeyStore, CortexEngine, generateKeypair } from "@mocaos/cortex-core";
import { createCortexHttpServer, type CortexHttpServer } from "../src/server.ts";
import {
  computeConsentPreviewDigest,
  createMountedAccessibleReviewRouter,
  P75_MOUNTED_REVIEW_SCHEMA,
  type MountedReviewSnapshot,
} from "../../../apps/inspector/src/p75-mounted-review.ts";

const SCOPE_ALPHA = "scope:alpha";
const SCOPE_BETA = "scope:beta";
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    try {
      await cleanups.pop()?.();
    } catch {
      /* already closed */
    }
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function daemonFixture(): Promise<{
  engine: CortexEngine;
  server: CortexHttpServer;
  url: string;
  admin: string;
  betaRead: string;
  alphaRead: string;
}> {
  const dir = tempDir("p107-29-");
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db") });
  const signer = generateKeypair("human:p107-29", "human");
  engine.registerPrincipal(signer);
  engine.createScope({ id: SCOPE_ALPHA, name: "Alpha", kind: "private" }, signer);
  engine.createScope({ id: SCOPE_BETA, name: "Beta", kind: "private" }, signer);
  const store = new ApiKeyStore(engine.db);
  const betaRead = store.create({ name: "beta-read", role: "read", scopes: [SCOPE_BETA] }).key;
  const alphaRead = store.create({ name: "alpha-read", role: "read", scopes: [SCOPE_ALPHA] }).key;
  const server = createCortexHttpServer(engine, signer, {
    apiKey: "agent-key",
    defaultScopeId: SCOPE_ALPHA,
  });
  const bound = await server.listen(0, "127.0.0.1");
  cleanups.push(async () => {
    await server.close();
    engine.close();
  });
  return { engine, server, url: bound.url, admin: "agent-key", betaRead, alphaRead };
}

function digestOf(html: string): string {
  const match = html.match(/data-preview-digest="([0-9a-f]{64})"/u);
  return match?.[1] ?? "";
}

describe("p107-29 /ui/review auth and scope fail-closed controls", () => {
  test("N1 anonymous GET/POST leak and mutate nothing", async () => {
    const fx = await daemonFixture();
    const get = await fetch(`${fx.url}/ui/review?format=json`);
    const getBody = await get.text();
    expect(getBody).not.toContain(P75_MOUNTED_REVIEW_SCHEMA);
    expect(getBody).not.toContain(SCOPE_ALPHA);
    const before = await fetch(`${fx.url}/ui/consent`, { headers: { "x-api-key": fx.admin } });
    const beforeDigest = digestOf(await before.text());
    const digest = computeConsentPreviewDigest({
      scopeId: SCOPE_ALPHA,
      captureConsent: false,
      modelEgressConsent: false,
    });
    const post = await fetch(`${fx.url}/ui/consent`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        scopeId: SCOPE_ALPHA,
        action: "grant",
        captureConsent: true,
        modelEgressConsent: true,
        previewDigest: digest,
      }),
    });
    expect([401, 403, 405]).toContain(post.status);
    const postBody = await post.text();
    expect(postBody).not.toContain("p75-mounted-review");
    const after = await fetch(`${fx.url}/ui/consent`, { headers: { "x-api-key": fx.admin } });
    expect(digestOf(await after.text())).toBe(beforeDigest);
  });

  test("N2 wrong-scope scoped key fails closed with no alpha leakage", async () => {
    const fx = await daemonFixture();
    const get = await fetch(`${fx.url}/ui/review?format=json`, {
      headers: { "x-api-key": fx.betaRead },
    });
    expect([401, 403]).toContain(get.status);
    const getBody = await get.text();
    expect(getBody).not.toContain(SCOPE_ALPHA);
    expect(getBody).not.toContain(P75_MOUNTED_REVIEW_SCHEMA);
    const before = await fetch(`${fx.url}/ui/consent`, { headers: { "x-api-key": fx.admin } });
    const beforeDigest = digestOf(await before.text());
    const digest = computeConsentPreviewDigest({
      scopeId: SCOPE_ALPHA,
      captureConsent: false,
      modelEgressConsent: false,
    });
    const post = await fetch(`${fx.url}/ui/consent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": fx.betaRead },
      body: JSON.stringify({
        scopeId: SCOPE_ALPHA,
        action: "grant",
        captureConsent: true,
        modelEgressConsent: true,
        previewDigest: digest,
      }),
    });
    expect([401, 403]).toContain(post.status);
    const after = await fetch(`${fx.url}/ui/consent`, { headers: { "x-api-key": fx.admin } });
    expect(digestOf(await after.text())).toBe(beforeDigest);
  });

  test("N3 read-only key cannot mutate /ui/consent on its own scope", async () => {
    const fx = await daemonFixture();
    const before = await fetch(`${fx.url}/ui/consent`, { headers: { "x-api-key": fx.admin } });
    const beforeDigest = digestOf(await before.text());
    const digest = computeConsentPreviewDigest({
      scopeId: SCOPE_ALPHA,
      captureConsent: false,
      modelEgressConsent: false,
    });
    const post = await fetch(`${fx.url}/ui/consent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": fx.alphaRead },
      body: JSON.stringify({
        scopeId: SCOPE_ALPHA,
        action: "grant",
        captureConsent: true,
        modelEgressConsent: true,
        previewDigest: digest,
      }),
    });
    expect([401, 403]).toContain(post.status);
    const after = await fetch(`${fx.url}/ui/consent`, { headers: { "x-api-key": fx.admin } });
    expect(digestOf(await after.text())).toBe(beforeDigest);
  });

  test("R1 authorized alpha read and admin consent action work live", async () => {
    const fx = await daemonFixture();
    const read = await fetch(`${fx.url}/ui/review?format=json`, {
      headers: { "x-api-key": fx.alphaRead },
    });
    expect(read.status).toBe(200);
    const data = (await read.json()) as Record<string, unknown>;
    expect(data["schema"]).toBe(P75_MOUNTED_REVIEW_SCHEMA);
    expect(data["scope"]).toBe(SCOPE_ALPHA);
    const before = await fetch(`${fx.url}/ui/consent`, { headers: { "x-api-key": fx.admin } });
    const beforeDigest = digestOf(await before.text());
    const grant = await fetch(`${fx.url}/ui/consent?locale=en`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": fx.admin },
      body: JSON.stringify({
        scopeId: SCOPE_ALPHA,
        action: "grant",
        captureConsent: true,
        modelEgressConsent: true,
        previewDigest: beforeDigest,
      }),
    });
    expect(grant.status).toBe(200);
    const grantHtml = await grant.text();
    expect(digestOf(grantHtml)).not.toBe(beforeDigest);
  });
});

const OLD_CLAIM = "OLD_CLAIM route evidence";
const OTHER_CLAIM = "OTHER_CLAIM current evidence";

function routerSnapshot(
  items: Array<Record<string, unknown>>,
  scopeId = SCOPE_ALPHA,
  selectedId = "ev-1",
): MountedReviewSnapshot {
  return { scopeId, scope: scopeId, grant: "granted", selectedId, items } as MountedReviewSnapshot;
}

describe("p107-29 stale selection and cross-scope snapshot controls", () => {
  test("N4 forgotten selected item clears stale bytes and exposes a focusable status notice", () => {
    const router = createMountedAccessibleReviewRouter({
      scopeId: SCOPE_ALPHA,
      subjectLabel: "Reviewer",
      snapshot: routerSnapshot([
        { id: "ev-1", evidenceId: "ev-1", kind: "evidence", quote: OLD_CLAIM, revision: "rev-4", changeReason: "old", affectedSection: "hours" },
        { id: "ev-2", evidenceId: "ev-2", kind: "evidence", quote: OTHER_CLAIM, revision: "rev-3", changeReason: "other", affectedSection: "hours" },
      ]),
    });
    router.handle({ path: "/ui/review", method: "GET", view: "open_evidence", selectedId: "ev-1" });
    const refreshed = router.handle({
      path: "/ui/review",
      method: "GET",
      view: "refresh_preview",
      selectedId: "ev-1",
      snapshot: routerSnapshot([
        { id: "ev-2", evidenceId: "ev-2", kind: "evidence", quote: OTHER_CLAIM, revision: "rev-3", changeReason: "other", affectedSection: "hours" },
      ]),
    });
    expect(refreshed.body).not.toContain("OLD_CLAIM");
    expect(refreshed.body).not.toContain("ev-1");
    const data = JSON.parse(
      router.handle({
        path: "/ui/review",
        method: "GET",
        format: "json",
        view: "refresh_preview",
        selectedId: "ev-1",
        snapshot: routerSnapshot([
          { id: "ev-2", evidenceId: "ev-2", kind: "evidence", quote: OTHER_CLAIM, revision: "rev-3", changeReason: "other", affectedSection: "hours" },
        ]),
      }).body,
    ) as Record<string, unknown>;
    expect(data["selectedId"]).toBeNull();
    expect(data["cacheCleared"]).toBe(true);
    const notice =
      refreshed.body.match(/data-p75="status-reason"[^>]*>([^<]*)</u) ??
      refreshed.body.match(/role="status"[^>]*>([^<]*)</u);
    expect(notice).not.toBeNull();
    expect(String(notice?.[1] ?? "")).toMatch(/forgotten|resolved|removed|no longer|unavailable|cleared|selection/iu);
  });

  test("N5 router rejects foreign-scope snapshot payloads", () => {
    const router = createMountedAccessibleReviewRouter({
      scopeId: SCOPE_ALPHA,
      subjectLabel: "Reviewer",
      snapshot: routerSnapshot([
        { id: "ev-alpha", evidenceId: "ev-alpha", quote: "ALPHA_SECRET", revision: "r1" },
      ]),
    });
    const res = router.handle({
      path: "/ui/review?format=json&view=open_evidence&selected=ev-beta",
      method: "GET",
      format: "json",
      view: "open_evidence",
      selectedId: "ev-beta",
      snapshot: {
        scopeId: SCOPE_BETA,
        scope: SCOPE_BETA,
        grant: "granted",
        evidence: [{ id: "ev-beta", evidenceId: "ev-beta", quote: "BETA_SECRET", revision: "r1" }],
      } as MountedReviewSnapshot,
    });
    expect(res.status).toBe(200);
    expect(res.body).not.toContain("BETA_SECRET");
    expect(res.body).not.toContain(`"scope":"${SCOPE_BETA}"`);
    expect(router.getState().scopeId).toBe(SCOPE_ALPHA);
    expect(router.getSelection()).not.toBe("ev-beta");
  });

  test("R2 surviving selection refresh preserves id and updates content; R3 same-scope snapshot renders", () => {
    const router = createMountedAccessibleReviewRouter({
      scopeId: SCOPE_ALPHA,
      subjectLabel: "Reviewer",
      snapshot: routerSnapshot([
        { id: "ev-1", evidenceId: "ev-1", quote: OLD_CLAIM, revision: "rev-4" },
      ]),
    });
    router.handle({ path: "/ui/review", method: "GET", view: "open_evidence", selectedId: "ev-1" });
    const refreshed = router.handle({
      path: "/ui/review",
      method: "GET",
      format: "json",
      view: "refresh_preview",
      selectedId: "ev-1",
      snapshot: routerSnapshot([
        { id: "ev-1", evidenceId: "ev-1", quote: "NEW_CLAIM", revision: "rev-5" },
      ]),
    });
    const data = JSON.parse(refreshed.body) as Record<string, unknown>;
    expect(data["selectedId"]).toBe("ev-1");
    expect(refreshed.body).toContain("NEW_CLAIM");
    expect(refreshed.body).not.toContain("OLD_CLAIM");

    const same = createMountedAccessibleReviewRouter({
      scopeId: SCOPE_ALPHA,
      subjectLabel: "Reviewer",
      snapshot: routerSnapshot([
        { id: "ev-alpha", evidenceId: "ev-alpha", quote: "ALPHA_SECRET", revision: "r1" },
      ], SCOPE_ALPHA, "ev-alpha"),
    });
    const res = same.handle({
      path: "/ui/review?format=json&view=open_evidence&selected=ev-alpha",
      method: "GET",
      format: "json",
      view: "open_evidence",
      selectedId: "ev-alpha",
    });
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as Record<string, unknown>;
    expect(body["scope"]).toBe(SCOPE_ALPHA);
    expect(body["selectedId"]).toBe("ev-alpha");
    expect(res.body).toContain("ALPHA_SECRET");
  });
});
