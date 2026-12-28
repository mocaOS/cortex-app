import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMountedAccessibleReviewRouter } from "../src/p75-mounted-review.ts";

type Res = { status: number; body: string; contentType: string };
type Router = { handle(req: Record<string, unknown>): Res };
const scopeId = "scope:p96-review-positive", id = "evidence:hours";
const quote = "The park opens at dawn.", reason = "Corrected gate time; <script>alert(1)</script>";
function item() {
  const source = join(tmpdir(), "p96-review-source.md");
  return { id, evidenceId: id, kind: "evidence", quote, sourceQuote: quote, source, sourcePath: source,
    revision: 4, changeReason: reason, reason, affectedSection: "hours", section: "hours",
    jobState: "ready", job_state: "ready" };
}
function snapshot(granted: boolean) {
  const it = item();
  return { scopeId, scope: scopeId, grant: granted, grantState: granted ? "granted" : "revoked",
    authorized: granted, evidence: [it], items: [it],
    beliefs: [{ id: "belief:hours", summary: quote, revision: 4, affectedSection: "hours", jobState: "ready" }],
    pageSections: [{ slug: "hours", section: "hours", summary: quote, revision: 4, affectedSection: "hours", jobState: "ready" }],
    jobs: [{ id: "job:hours", state: "ready", jobState: "ready" }] };
}
function createRouter(granted = true): Router {
  return createMountedAccessibleReviewRouter({ scopeId, subjectLabel: "Ada Lovelace", snapshot: snapshot(granted) }) as unknown as Router;
}
function req(view: string, granted = true, selected = id): Record<string, unknown> {
  return { path: "/ui/review", method: "GET", locale: "en", view, snapshot: snapshot(granted),
    selectedId: selected, selectedItemId: selected, selected, itemId: selected };
}
function assertFocus(html: string): void {
  expect(html).toMatch(/aria-current=|aria-selected=|data-selected|data-focus|tabindex=["']0["']|autofocus/u);
  for (const m of html.matchAll(/\btabindex=["']([^"']+)["']/gu)) expect(Number.parseInt(m[1] ?? "", 10)).toBeLessThanOrEqual(0);
}
describe("p96 mounted review live snapshot", () => {
  test("open_evidence renders live scope, quote, reason, section and job with focus", () => {
    const res = createRouter().handle(req("open_evidence"));
    expect(res.status).toBe(200);
    expect(res.contentType.toLowerCase()).toContain("text/html");
    for (const text of [quote, scopeId, "hours", "Corrected gate time", "ready"]) expect(res.body).toContain(text);
    expect(res.body).not.toContain(reason);
    assertFocus(res.body);
  });
  test("refresh_preview preserves the selected item across a new snapshot", () => {
    const router = createRouter();
    expect(router.handle(req("open_evidence")).status).toBe(200);
    const refreshed = router.handle({ ...req("refresh_preview"), snapshot: { ...snapshot(true), revision: 5 } });
    expect(refreshed.status).toBe(200);
    expect(refreshed.body).toContain(id);
    expect(refreshed.body).toContain(quote);
    expect(refreshed.body).toMatch(/aria-current=["'](?:true|page|step)["']|aria-selected=["']true["']|data-(?:selected|focus)(?:-id)?=["'][^"']*evidence:hours/iu);
    assertFocus(refreshed.body);
  });
  test("revoked access clears selected cached quote and shows a text reason", () => {
    const router = createRouter();
    expect(router.handle(req("open_evidence")).body).toContain(quote);
    const revoked = router.handle(req("open_evidence", false));
    expect(revoked.status).toBe(200);
    expect(revoked.body).not.toContain(quote);
    expect(revoked.body).not.toContain("p96-review-source.md");
    expect(revoked.body).toMatch(/revoked|denied|not granted|withdrawn/iu);
  });
});
