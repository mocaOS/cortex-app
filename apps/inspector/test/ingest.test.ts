/**
 * Hermetic tests for the `/ui` bulk-ingest surface (View 05).
 *
 * Covers the rendered markup, the client's daemon endpoints, and the
 * XSS-safe filename path (textContent only, no innerHTML anywhere).
 */

import { describe, expect, test } from "bun:test";

import { renderInspectorHtml } from "../src/index.ts";
import { INSPECTOR_CLIENT_JS } from "../src/client/index.ts";
import { CLIENT_INGEST } from "../src/client/ingest.ts";

function evalIngest<T>(names: string[]): T {
  const factory = new Function(
    `${CLIENT_INGEST}\nreturn { ${names.map((name) => `${name}: ${name}`).join(", ")} };`,
  );
  return factory() as T;
}

describe("ingest tab markup", () => {
  test("renders 05 Ingest next to the audit tab with a matching panel", () => {
    const html = renderInspectorHtml({ nonce: "nonce-ingest-tab" });
    expect(html).toContain('data-view="ingest"');
    expect(html).toContain('id="tab-ingest"');
    expect(html).toContain('aria-controls="view-ingest"');
    expect(html).toContain('id="view-ingest"');
    expect(html).toContain("05");
    expect(html.indexOf('data-view="audit"')).toBeLessThan(html.indexOf('data-view="ingest"'));
    expect((html.match(/<section class="view[^"]*" id="view-/gu) ?? []).length).toBe(5);
  });

  test("exposes the drop zone, directory input, progress bar and job list", () => {
    const html = renderInspectorHtml({ nonce: "nonce-ingest-controls" });
    for (const id of [
      "ingest-drop",
      "ingest-file-input",
      "ingest-selection",
      "ingest-start",
      "ingest-dir-path",
      "ingest-dir-start",
      "ingest-progress",
      "ingest-progress-bar",
      "ingest-results",
      "ingest-jobs",
      "ingest-refresh-graph",
    ]) {
      expect(html).toContain(`id="${id}"`);
    }
    expect(html).toContain('type="file" multiple webkitdirectory');
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('value="/data/imports"');
  });
});

describe("ingest client runtime", () => {
  test("references the four ingest endpoints", () => {
    for (const route of [
      "/v1/ingest/batch",
      "/v1/ingest/dir",
      "/v1/ingest/status",
      "/v1/ingest/jobs",
    ]) {
      expect(INSPECTOR_CLIENT_JS).toContain(route);
    }
    expect(INSPECTOR_CLIENT_JS).toContain("bindIngest()");
    expect(INSPECTOR_CLIENT_JS).toContain("loadIngestJobs()");
    expect(INSPECTOR_CLIENT_JS).toContain("new FormData()");
  });

  test("never assigns markup: filenames flow through textContent only", () => {
    expect(INSPECTOR_CLIENT_JS).not.toContain("innerHTML");
    expect(INSPECTOR_CLIENT_JS).toContain("safeIngestName");
    expect(INSPECTOR_CLIENT_JS).toContain("textContent");
  });

  test("hostile filenames survive verbatim but are only used as text", () => {
    const { safeIngestName } = evalIngest<{ safeIngestName(name: unknown): string }>([
      "safeIngestName",
    ]);
    const payload = `<img src=x onerror="alert(1)">.md`;
    expect(safeIngestName(payload)).toBe(payload);
    expect(safeIngestName("bad\u0000name\u001f.md")).toBe("badname.md");
    expect(safeIngestName(undefined)).toBe("");
  });
});
