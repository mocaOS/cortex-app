/**
 * Hermetic tests for the `/ui` Documents view (View 1).
 *
 * Covers the rendered upload/directory/GitHub markup, the 2,000-file
 * auto-batching contract, the daemon endpoints, and the XSS-safe filename path
 * (textContent only, never `innerHTML`).
 */

import { describe, expect, test } from "bun:test";

import { renderInspectorHtml } from "../src/index.ts";
import { INSPECTOR_CLIENT_JS } from "../src/client/index.ts";
import { CLIENT_DOCUMENTS } from "../src/client/documents.ts";

function evalDocuments<T>(names: string[]): T {
  const factory = new Function(
    `${CLIENT_DOCUMENTS}\nreturn { ${names.map((name) => `${name}: ${name}`).join(", ")} };`,
  );
  return factory() as T;
}

describe("documents view markup", () => {
  test("renders the upload dropzone, directory import and GitHub panels", () => {
    const html = renderInspectorHtml({ nonce: "nonce-documents" });
    for (const id of [
      "doc-drop",
      "doc-file-input",
      "doc-selection",
      "doc-chunk",
      "doc-upload-start",
      "doc-progress",
      "doc-progress-bar",
      "doc-progress-label",
      "doc-upload-result",
      "doc-dir-path",
      "doc-dir-start",
      "gh-repo-url",
      "gh-branch",
      "gh-globs",
      "gh-token",
      "gh-interval",
      "gh-connect-btn",
      "gh-list",
    ]) {
      expect(html).toContain(`id="${id}"`);
    }
    expect(html).toContain('type="file" multiple webkitdirectory');
    expect(html).toContain('value="/data/imports"');
    expect(html).toContain('value="**/*.md, **/*.pdf, **/*.txt"');
    expect(html).toContain('<details class="details">');
    expect(html).toContain("Server directory import");
  });

  test("renders the searchable, paginated documents table card", () => {
    const html = renderInspectorHtml({ nonce: "nonce-documents-table" });
    for (const id of [
      "docs-search",
      "docs-filter",
      "docs-refresh",
      "docs-count",
      "docs-table-host",
      "docs-pagination",
    ]) {
      expect(html).toContain(`id="${id}"`);
    }
    for (const option of ["all", "upload", "github", "api"]) {
      expect(html).toContain(`<option value="${option}">`);
    }
    expect(html).toContain("Ingested documents");
  });
});

describe("documents client runtime", () => {
  test("auto-batches up to 2,000 files through the shared ingest job model", () => {
    expect(INSPECTOR_CLIENT_JS).toContain("DOC_MAX_FILES = 2000");
    expect(INSPECTOR_CLIENT_JS).toContain("DOC_BATCH_FILES = 100");
    expect(INSPECTOR_CLIENT_JS).toContain("MAX 2,000 FILES");
    expect(INSPECTOR_CLIENT_JS).toContain("batch");
    for (const route of [
      "/v1/ingest/batch",
      "/v1/ingest/dir",
      "/v1/ingest/status",
      "/v1/documents",
      "/v1/sources/github",
    ]) {
      expect(INSPECTOR_CLIENT_JS).toContain(route);
    }
    expect(INSPECTOR_CLIENT_JS).toContain("new FormData()");
    expect(INSPECTOR_CLIENT_JS).toContain("bindDocuments()");
    expect(INSPECTOR_CLIENT_JS).toContain("loadDocuments(");
    expect(INSPECTOR_CLIENT_JS).toContain("loadGithubConnections()");
  });

  test("documents table filters by scope, query, source type and offset", () => {
    expect(INSPECTOR_CLIENT_JS).toContain("/v1/documents?scope=");
    expect(INSPECTOR_CLIENT_JS).toContain("&q=");
    expect(INSPECTOR_CLIENT_JS).toContain("sourceType=");
    expect(INSPECTOR_CLIENT_JS).toContain("&offset=");
    expect(INSPECTOR_CLIENT_JS).toContain("method: 'DELETE'");
    expect(INSPECTOR_CLIENT_JS).toContain("'/v1/sources/github/' + enc(id) + '/sync'");
  });

  test("never assigns markup: filenames flow through textContent only", () => {
    expect(INSPECTOR_CLIENT_JS).not.toContain(".innerHTML");
    expect(INSPECTOR_CLIENT_JS).toContain("docSafeName");
    expect(INSPECTOR_CLIENT_JS).toContain("textContent");
    expect(CLIENT_DOCUMENTS).not.toContain(".innerHTML");
  });

  test("hostile filenames survive verbatim but are only used as text", () => {
    const { docSafeName } = evalDocuments<{ docSafeName(name: unknown): string }>(["docSafeName"]);
    const payload = `<img src=x onerror="alert(1)">.md`;
    expect(docSafeName(payload)).toBe(payload);
    expect(docSafeName("bad\u0000name\u001f.md")).toBe("badname.md");
    expect(docSafeName(undefined)).toBe("");
  });
});
