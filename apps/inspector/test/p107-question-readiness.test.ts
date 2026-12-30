/** Wave 107 Lane 6: Inspector Questions & Readiness subview contract. */
import { describe, expect, test } from "bun:test";
import { renderInspectorHtml } from "../src/html.ts";
import { INSPECTOR_CLIENT_JS } from "../src/client/index.ts";

describe("p107 question readiness subview", () => {
  test("renders Questions & Readiness under Advanced while preserving four top-level views", () => {
    const html = renderInspectorHtml({});
    expect(html).toContain('id="subtab-questions"');
    expect(html).toContain('data-subview="questions"');
    expect(html).toContain('id="subview-questions"');
    expect(html).toContain('role="tabpanel"');
    expect(html).toContain('id="questions-apply-btn"');
    expect(html).toMatch(/id="questions-apply-btn"[^>]*disabled/u);
    expect(html).toContain('id="questions-status"');
    expect(html).toMatch(/id="questions-status"[^>]*role="status"/u);
    expect(html).toMatch(/id="questions-status"[^>]*aria-live="polite"/u);
    expect(html).toMatch(/id="questions-status"[^>]*tabindex="-1"/u);
    const topLevelViews = [...html.matchAll(/<section class="view[^"]*" id="view-[^"]+"/gu)];
    expect(topLevelViews).toHaveLength(4);
    expect((html.match(/data-view="/gu) ?? []).length).toBeGreaterThanOrEqual(4);
  });

  test("client implements one-step armed preview, r409 re-preview and boot-time zero fetch", () => {
    for (const needle of [
      "/v1/questions",
      "/v1/pages/",
      "/preview",
      "/refresh",
      "/v1/jobs?limit=1",
      "expectedRevision",
      "question.stale_preview",
      "/ui/review?view=open_evidence",
      "previewArmed",
    ]) {
      expect(INSPECTOR_CLIENT_JS).toContain(needle);
    }
    expect(INSPECTOR_CLIENT_JS).not.toContain(".innerHTML");
    expect(INSPECTOR_CLIENT_JS).toContain("bindQuestions()");
    expect(INSPECTOR_CLIENT_JS).not.toMatch(/function initInspector\(\)[\s\S]*loadQuestionsView\(\)[\s\S]*activateView\('graph'\)/u);
  });
});
