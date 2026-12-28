/**
 * p96-31 — negative control for the mounted Inspector review: revoking access
 * clears cached evidence and a stale browser selection cannot restore it.
 */
import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMountedAccessibleReviewRouter } from "../src/p75-mounted-review.ts";

const SCOPE = "scope:p96-31";
const QUOTE = "Route 7 cold lane remains open after withdrawal.";
const UPDATED = "Route 7 cold lane now serves zone 3.";
const SOURCE = join(tmpdir(), "p96-31-evidence.md");
function evidence(quote: string, revision: string) {
  return {
    id: "ev-1", evidenceId: "ev-1", sourceQuote: quote, quote, revision,
    changeReason: "Corrected dispatch route", affectedSection: "routes", sectionKey: "routes", jobState: "queued", sourceUri: SOURCE,
  };
}
function snapshot(quote: string, revision: string) {
  return {
    scopeId: SCOPE, scope: SCOPE, scopeLabel: "dispatch",
    grant: "granted", granted: true, captureConsent: true, modelEgressConsent: true,
    sourceQuote: quote, quote, revision, changeReason: "Corrected dispatch route",
    affectedSection: "routes", sectionKey: "routes", jobState: "queued", sourceUri: SOURCE,
    source: { quote, revision, uri: SOURCE },
    evidence: [evidence(quote, revision)],
    beliefs: [{ id: "belief-1", summary: "Route 7 remains open", revision }],
    pageSections: [{ sectionKey: "routes", heading: "Routes", summary: "Route 7 remains open", revision, jobState: "queued" }],
    selectedId: "ev-1", selected: "ev-1",
  };
}
function expectText(body: string, present: readonly string[], absent: readonly string[] = []): void {
  for (const text of present) expect(body).toContain(text);
  for (const text of absent) expect(body).not.toContain(text);
}
type Router = ReturnType<typeof createMountedAccessibleReviewRouter>;
function view(router: Router, snapshotInput: ReturnType<typeof snapshot>, name: string) {
  const fields = { view: name, selectedId: "ev-1", selected: "ev-1", snapshot: snapshotInput };
  return router.handle({
    path: "/ui/review", method: "GET", ...fields, body: { action: name, ...fields },
  } as unknown as Parameters<Router["handle"]>[0]);
}
describe("p96 mounted review negative controls", () => {
  test("revoking access clears cached evidence and stale selection cannot restore it", () => {
    const router = createMountedAccessibleReviewRouter({
      scopeId: SCOPE, subjectLabel: "Dispatch review", captureConsent: true, modelEgressConsent: true,
    });
    const opened = view(router, snapshot(QUOTE, "rev-4"), "open_evidence");
    expect(opened.status).toBe(200);
    expectText(opened.body, [QUOTE, "routes", "rev-4", "queued"]);

    const refreshed = view(router, snapshot(UPDATED, "rev-5"), "refresh_preview");
    expect(refreshed.status).toBe(200);
    expectText(refreshed.body, [UPDATED, "ev-1"]);

    const revoked = router.handle({
      path: "/ui/consent", method: "POST",
      body: { scopeId: SCOPE, action: "revoke", previewDigest: router.getState().previewDigest },
    });
    expect(revoked.status).toBe(200);
    expect(revoked.mutated).toBe(true);
    expect(revoked.state.modelEgressConsent).toBe(false);
    expectText(revoked.body, [], [QUOTE, UPDATED]);

    const stale = view(router, snapshot(UPDATED, "rev-5"), "open_evidence");
    expect(stale.status).toBe(200);
    expectText(stale.body, [], [QUOTE, UPDATED, "ev-1"]);
  });
});
