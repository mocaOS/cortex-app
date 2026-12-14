/**
 * Hermetic tests for the `/ui` Documents view (View 1).
 *
 * Covers the rendered upload/directory/multi-forge Git/connector markup, the
 * 2,000-file auto-batching contract, the daemon endpoints, the plain-language
 * forge error translator, the schema-driven connector form and the XSS-safe
 * filename path (textContent only, never `innerHTML`).
 */

import { describe, expect, test } from "bun:test";

import { renderInspectorHtml } from "../src/index.ts";
import { INSPECTOR_CLIENT_JS } from "../src/client/index.ts";
import { CLIENT_CORE } from "../src/client/core.ts";
import { CLIENT_DOCUMENTS } from "../src/client/documents.ts";

function evalDocuments<T>(names: string[]): T {
  const factory = new Function(
    `${CLIENT_DOCUMENTS}\nreturn { ${names.map((name) => `${name}: ${name}`).join(", ")} };`,
  );
  return factory() as T;
}

/** Evaluate shipped functions inside the same closure the browser uses. */
function evalWithCore<T>(names: string[]): T {
  const factory = new Function(
    `return ${CLIENT_CORE.trim()}\n${CLIENT_DOCUMENTS}\nreturn { ${names
      .map((name) => `${name}: ${name}`)
      .join(", ")} };\n})();`,
  );
  return factory() as T;
}

/** Minimal DOM node with the exact surface the client runtime touches. */
class FakeElement {
  tagName: string;
  children: FakeElement[] = [];
  attrs = new Map<string, string>();
  className = "";
  textContent = "";
  type = "";
  value = "";
  checked = false;
  placeholder = "";
  required = false;
  disabled = false;
  title = "";
  hidden = false;
  style: Record<string, string> = {};

  constructor(tag: string) {
    this.tagName = tag;
  }

  get firstChild(): FakeElement | null {
    return this.children[0] ?? null;
  }

  appendChild(child: FakeElement): FakeElement {
    this.children.push(child);
    return child;
  }

  removeChild(child: FakeElement): FakeElement {
    this.children = this.children.filter((entry) => entry !== child);
    return child;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  closest(): null {
    return null;
  }

  addEventListener(): void {}
}

function flatten(node: FakeElement): FakeElement[] {
  const out: FakeElement[] = [];
  const walk = (entry: FakeElement): void => {
    out.push(entry);
    entry.children.forEach(walk);
  };
  walk(node);
  return out;
}

function installFakeDom(elements: Record<string, FakeElement> = {}): () => void {
  const global = globalThis as { document?: unknown };
  const saved = global.document;
  global.document = {
    getElementById: (id: string) => elements[id] ?? null,
    createElement: (tag: string) => new FakeElement(tag),
    addEventListener: () => undefined,
  };
  return () => {
    global.document = saved;
  };
}

describe("documents view markup", () => {
  test("renders the upload dropzone, directory import and multi-forge Git panel", () => {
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
      "gh-vendor",
      "gh-base-url-wrap",
      "gh-base-url",
      "gh-scope-hint",
      "gh-repo-url",
      "gh-branch",
      "gh-globs",
      "gh-token",
      "gh-interval",
      "gh-wiki-enabled",
      "gh-verify-btn",
      "gh-verify-status",
      "gh-browse-btn",
      "gh-browse-list",
      "gh-error-notice",
      "gh-connect-btn",
      "gh-list",
    ]) {
      expect(html).toContain(`id="${id}"`);
    }
    expect(html).toContain("Git repositories (GitHub · GitLab · Gitea)");
    // Raster images are first-class uploads: the picker accepts them and the
    // dropzone copy names them, so an operator never has to guess.
    const fileInput = /<input id="doc-file-input"[^>]*>/u.exec(html)?.[0] ?? "";
    expect(fileInput).toContain('accept="');
    for (const extension of [".png", ".jpg", ".jpeg", ".webp", ".gif"]) {
      expect(fileInput).toContain(extension);
    }
    expect(html).toContain("PNG · JPEG · WebP · GIF");
    // The instance URL stays available for GitHub Enterprise too.
    expect(html).not.toContain('id="gh-base-url-wrap" style="flex:1 1 220px" hidden');
    expect(html).toContain(
      'placeholder="https://github.example.org (optional — leave blank for github.com)"',
    );
    // A blank branch lets the daemon auto-detect main/master/etc.
    expect(html).toContain('placeholder="Auto (default branch)"');
    for (const vendor of ["github", "gitlab", "gitea"]) {
      expect(html).toContain(`<option value="${vendor}">`);
    }
    expect(html).toContain("Instance URL (optional)");
    expect(html).toContain("Include wiki");
    expect(html).toContain("Test token");
    expect(html).toContain("Browse repos");
    expect(html).toContain('type="file" multiple webkitdirectory');
    expect(html).toContain('value="/data/imports"');
    expect(html).toContain('value="**/*.md, **/*.pdf, **/*.txt"');
    expect(html).toContain('<details class="details">');
    expect(html).toContain("Server directory import");
  });

  test("renders the generic connectors panel with schema-driven form hosts", () => {
    const html = renderInspectorHtml({ nonce: "nonce-connectors" });
    for (const id of [
      "connectors-panel",
      "conn-plugin",
      "conn-plugin-desc",
      "conn-name",
      "conn-interval",
      "conn-fields",
      "conn-verify-btn",
      "conn-verify-status",
      "conn-connect-btn",
      "conn-list",
    ]) {
      expect(html).toContain(`id="${id}"`);
    }
    expect(html).toContain("Connectors (Paperless-ngx &amp; Plugins)");
    for (const value of ["0", "15", "60", "360", "1440"]) {
      expect(html).toContain(`<option value="${value}">`);
    }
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
    for (const option of [
      "all",
      "upload",
      "github",
      "gitlab",
      "gitea",
      "paperless-ngx",
      "api",
    ]) {
      expect(html).toContain(`<option value="${option}">`);
    }
    expect(html).toContain("Ingested documents");
  });

  test("moves the add-source forms behind a compact strip and collapsible tabs", () => {
    const html = renderInspectorHtml({ nonce: "nonce-documents-library-first" });
    expect(html).toContain('class="docs-sources-strip"');
    expect(html).toMatch(/id="docs-sources-panel"[^>]*hidden/u);
    // The ingested-documents card is rendered after the (collapsed) sources
    // panel, so the library owns the fold when documents exist.
    expect(html.indexOf('id="docs-table-host"')).toBeGreaterThan(
      html.indexOf('id="docs-sources-panel"'),
    );
    expect(html.indexOf('id="doc-drop"')).toBeGreaterThan(html.indexOf('id="docs-sources-panel"'));
    expect(html.indexOf('id="doc-drop"')).toBeLessThan(html.indexOf('id="docs-table-host"'));
    expect(html).toContain('id="docs-tab-git"');
    expect(html).toContain('id="docs-pane-git"');
    expect(INSPECTOR_CLIENT_JS).toContain("docSourcesDismissed");
    expect(INSPECTOR_CLIENT_JS).toContain("docs-pane-");
  });
});

describe("documents client runtime", () => {
  test("auto-batches up to 2,000 files through the shared ingest job model", () => {
    expect(INSPECTOR_CLIENT_JS).toContain("DOC_MAX_FILES = 2000");
    expect(INSPECTOR_CLIENT_JS).toContain("DOC_BATCH_FILES = 100");
    // The two cap messages interpolate the daemon's own /health.ingest cap
    // (which defaults to 2,000), so the literal copy names the limit by value.
    expect(INSPECTOR_CLIENT_JS).toContain("' FILES PER SELECTION — EXTRA FILES IGNORED'");
    expect(INSPECTOR_CLIENT_JS).toContain("' FILES PER UPLOAD · SELECT A SMALLER BATCH'");
    expect(INSPECTOR_CLIENT_JS).toContain("docCountLabel(caps.maxFiles)");
    expect(INSPECTOR_CLIENT_JS).toContain("batch");
    for (const route of [
      "/v1/ingest/batch",
      "/v1/ingest/dir",
      "/v1/ingest/status",
      "/v1/documents",
      "/v1/sources/git",
      "/v1/sources/git/verify",
      "/v1/sources/git/browse",
      "/v1/connectors",
      "/v1/sources/connectors",
    ]) {
      expect(INSPECTOR_CLIENT_JS).toContain(route);
    }
    expect(INSPECTOR_CLIENT_JS).toContain("new FormData()");
    expect(INSPECTOR_CLIENT_JS).toContain("bindDocuments()");
    expect(INSPECTOR_CLIENT_JS).toContain("loadDocuments(");
    expect(INSPECTOR_CLIENT_JS).toContain("loadGitConnections()");
    expect(INSPECTOR_CLIENT_JS).toContain("loadConnectorPlugins()");
    expect(INSPECTOR_CLIENT_JS).toContain("loadConnectorSources()");
    // Older daemons keep answering on the backwards-compatible GitHub alias.
    expect(INSPECTOR_CLIENT_JS).toContain("/v1/sources/github?scope=");
  });

  test("documents table filters by scope, query, source type and offset", () => {
    expect(INSPECTOR_CLIENT_JS).toContain("/v1/documents?scope=");
    expect(INSPECTOR_CLIENT_JS).toContain("&q=");
    expect(INSPECTOR_CLIENT_JS).toContain("sourceType=");
    expect(INSPECTOR_CLIENT_JS).toContain("&offset=");
    expect(INSPECTOR_CLIENT_JS).toContain("method: 'DELETE'");
    expect(INSPECTOR_CLIENT_JS).toContain("'/v1/sources/git/' + enc(id) + '/sync'");
    expect(INSPECTOR_CLIENT_JS).toContain("'/v1/sources/git/' + enc(id) + '/abort'");
    expect(INSPECTOR_CLIENT_JS).toContain("'/v1/sources/connectors/' + enc(id) + '/sync'");
    expect(INSPECTOR_CLIENT_JS).toContain("'/v1/sources/connectors/' + enc(id) + '/abort'");
  });

  test("the vendor selector drives the instance URL and the exact scope hints", () => {
    const docs = evalDocuments<{ DOC_GIT_SCOPE_HINTS: Record<string, string> }>([
      "DOC_GIT_SCOPE_HINTS",
    ]);
    expect(Object.keys(docs.DOC_GIT_SCOPE_HINTS).sort()).toEqual([
      "gitea",
      "github",
      "gitlab",
    ]);
    expect(docs.DOC_GIT_SCOPE_HINTS.github).toContain("Contents (Read-only)");
    expect(docs.DOC_GIT_SCOPE_HINTS.github).toContain("Metadata (Read-only)");
    expect(docs.DOC_GIT_SCOPE_HINTS.github).toContain("classic repo scope");
    expect(docs.DOC_GIT_SCOPE_HINTS.gitlab).toContain("read_api + read_repository");
    expect(docs.DOC_GIT_SCOPE_HINTS.gitlab).toContain("read_user not needed");
    expect(docs.DOC_GIT_SCOPE_HINTS.gitlab).toContain("Code: Download");
    expect(docs.DOC_GIT_SCOPE_HINTS.gitlab).toContain("Wiki: Read");
    expect(docs.DOC_GIT_SCOPE_HINTS.gitea).toContain("Repository: Read");
    expect(docs.DOC_GIT_SCOPE_HINTS.gitea).toContain("read:user not needed");
    // The instance URL is only meaningful for GitLab/Gitea/custom GHE.
    expect(INSPECTOR_CLIENT_JS).toContain("gh-base-url-wrap");
    expect(INSPECTOR_CLIENT_JS).toContain("docSyncGitVendorUi");
  });

  test("mirrors the daemon's plain-language git error translation", () => {
    const docs = evalDocuments<{
      docExplainGitError(raw: unknown): { title: string; fix: string; raw: string };
    }>(["docExplainGitError"]);

    const granular = docs.docExplainGitError(
      '{"message":"403 insufficient_granular_scope"}',
    );
    expect(granular.title.toLowerCase()).toContain("scope");
    expect(granular.fix).toContain("read_api + read_repository");
    expect(granular.fix).toContain("read_user is not needed");
    expect(granular.fix).toContain("Code: Download");
    expect(granular.raw).toContain("insufficient_granular_scope");

    const required = docs.docExplainGitError('{"message":"required scope"}');
    expect(required.fix).toContain("Repository: Read");

    const github = docs.docExplainGitError(
      "Resource not accessible by personal access token",
    );
    expect(github.fix).toContain("Contents");
    expect(github.fix).toContain("Metadata");

    const expired = docs.docExplainGitError("HTTP 401 Bad credentials");
    expect(expired.title).toContain("rejected");

    const missing = docs.docExplainGitError("404 project not found");
    expect(missing.title.toLowerCase()).toContain("not found");

    const offline = docs.docExplainGitError(
      "TypeError: fetch failed: could not resolve host git.example.org",
    );
    expect(offline.title.toLowerCase()).toContain("unreachable");

    const clone = docs.docExplainGitError("fatal: could not read from remote repository");
    expect(clone.title.toLowerCase()).toContain("clone");

    const unknown = docs.docExplainGitError("");
    expect(unknown.raw).toBe("");
    expect(unknown.fix.length).toBeGreaterThan(10);

    // The notice renders raw provider detail through createElement only.
    expect(CLIENT_DOCUMENTS).toContain("'Raw provider response'");
    expect(CLIENT_DOCUMENTS).toContain("el('details', 'details notice__raw')");
    expect(CLIENT_DOCUMENTS).toContain("docGitExplained");
  });

  test("git rows render vendor, wiki, status, metrics, error notice and abort", () => {
    const restore = installFakeDom();
    try {
      const api = evalWithCore<{
        docGitRow(connection: unknown): FakeElement;
      }>(["docGitRow"]);
      const row = api.docGitRow({
        id: "git_1",
        vendor: "gitlab",
        repoUrl: "https://gitlab.example.org/group/sub/project",
        wikiEnabled: true,
        lastStatus: "syncing",
        branch: "main",
        documentCount: 1200,
        lastCommitSha: "abcdef1234567",
        lastError: "403 insufficient_scope",
      });
      const nodes = flatten(row);
      const text = nodes.map((node) => node.textContent).join(" | ");
      expect(text).toContain("GITLAB");
      expect(text).toContain("WIKI");
      expect(text).toContain("SYNCING");
      expect(text).toContain("BRANCH");
      expect(text).toContain("1,200");
      expect(text).toContain("abcdef1");
      expect(text).toContain("Token is authenticated but is missing a required scope");
      expect(text).toContain("Raw provider response");

      const buttons = nodes.filter((node) => node.tagName === "button");
      expect(buttons.map((node) => node.textContent)).toEqual([
        "Sync now",
        "Abort",
        "Remove",
      ]);
      expect(buttons[1]?.getAttribute("data-active")).toBe("true");
      expect(buttons.every((node) => node.getAttribute("onclick") === null)).toBe(true);

      // A github row without a wiki and without errors stays calm.
      const plainRow = api.docGitRow({
        id: "git_2",
        vendor: "github",
        repoUrl: "https://github.com/org/repo",
        branch: "main",
      });
      const plainText = flatten(plainRow)
        .map((node) => node.textContent)
        .join(" | ");
      expect(plainText).toContain("GITHUB");
      expect(plainText).not.toContain("WIKI");
      expect(plainText).toContain("IDLE");
      expect(
        flatten(plainRow)
          .filter((node) => node.tagName === "button")
          .map((node) => node.getAttribute("data-active")),
      ).toEqual([null, "false", null]);
    } finally {
      restore();
    }
  });

  test("the generic connector form is rendered strictly from configSchema", () => {
    const host = new FakeElement("div");
    const restore = installFakeDom({ "conn-fields": host });
    try {
      const api = evalWithCore<{
        connRenderFields(plugin: unknown): void;
        connCollect(): { config: Record<string, unknown>; secrets: Record<string, unknown> };
      }>(["connRenderFields", "connCollect"]);

      api.connRenderFields({
        id: "paperless-ngx",
        label: "Paperless-ngx",
        configSchema: [
          {
            key: "baseUrl",
            label: "Paperless URL",
            type: "url",
            required: true,
            placeholder: "https://paperless.example.org",
          },
          { key: "token", label: "API token", type: "secret", required: true },
          { key: "tagIds", label: "Tag ids", type: "csv", description: "Comma separated" },
          { key: "pageSize", label: "Page size", type: "number", defaultValue: 50 },
          { key: "includeArchived", label: "Include archived", type: "boolean" },
        ],
      });

      expect(host.children).toHaveLength(5);
      const inputs = host.children.map(
        (label) => label.children.find((child) => child.tagName === "input")!,
      );
      expect(host.children[0]?.children[0]?.textContent).toContain("Paperless URL *");
      expect(inputs[0]?.type).toBe("text");
      expect(inputs[0]?.className).toContain("input--mono");
      expect(inputs[0]?.placeholder).toBe("https://paperless.example.org");
      expect(inputs[0]?.required).toBe(true);
      expect(inputs[1]?.type).toBe("password");
      expect(inputs[2]?.className).toContain("input--mono");
      expect(inputs[3]?.type).toBe("number");
      expect(inputs[3]?.value).toBe("50");
      expect(inputs[4]?.type).toBe("checkbox");

      inputs[0]!.value = "https://paperless.example.org";
      inputs[1]!.value = "tok_live_123";
      inputs[2]!.value = "1, 2 ,";
      inputs[4]!.checked = true;
      const payload = api.connCollect();
      expect(payload.secrets).toEqual({ token: "tok_live_123" });
      expect(payload.config).toEqual({
        baseUrl: "https://paperless.example.org",
        tagIds: ["1", "2"],
        pageSize: 50,
        includeArchived: true,
      });
    } finally {
      restore();
    }
  });

  test("connector discovery fails open on daemons without /v1/connectors", async () => {
    const select = new FakeElement("select");
    const connect = new FakeElement("button");
    const verify = new FakeElement("button");
    const restore = installFakeDom({
      "conn-plugin": select,
      "conn-connect-btn": connect,
      "conn-verify-btn": verify,
    });
    const savedFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({
      ok: false,
      status: 404,
      text: async () => '{"error":"not found"}',
    })) as unknown as typeof fetch;
    try {
      const api = evalWithCore<{ loadConnectorPlugins(): void }>([
        "loadConnectorPlugins",
      ]);
      api.loadConnectorPlugins();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(select.disabled).toBe(true);
      expect(select.children).toHaveLength(1);
      expect(select.children[0]?.textContent).toBe(
        "Connectors unavailable on this daemon",
      );
      expect(connect.disabled).toBe(true);
      expect(verify.disabled).toBe(true);
    } finally {
      globalThis.fetch = savedFetch;
      restore();
    }
  });

  test("the vendor switch keeps the instance URL visible and clears a foreign URL", () => {
    const wrap = new FakeElement("label");
    const base = new FakeElement("input");
    const vendor = new FakeElement("select");
    const token = new FakeElement("input");
    const repo = new FakeElement("input");
    const hint = new FakeElement("p");
    const panel = new FakeElement("section");
    const restore = installFakeDom({
      "gh-base-url-wrap": wrap,
      "gh-base-url": base,
      "gh-vendor": vendor,
      "gh-token": token,
      "gh-repo-url": repo,
      "gh-scope-hint": hint,
      "view-documents": panel,
    });
    try {
      const api = evalWithCore<{ docSyncGitVendorUi(): string }>(["docSyncGitVendorUi"]);

      vendor.value = "github";
      expect(api.docSyncGitVendorUi()).toBe("github");
      // GitHub Enterprise still gets an instance URL field.
      expect(wrap.hidden).toBe(false);
      expect(wrap.attrs.has("hidden")).toBe(false);
      expect(base.placeholder).toBe(
        "https://github.example.org (optional — leave blank for github.com)",
      );
      expect(hint.textContent).toContain("Contents (Read-only)");
      expect(panel.getAttribute("data-git-vendor")).toBe("github");

      vendor.value = "gitlab";
      expect(api.docSyncGitVendorUi()).toBe("gitlab");
      expect(wrap.hidden).toBe(false);
      expect(base.placeholder).toBe(
        "https://gitlab.example.org (optional — defaults to gitlab.com)",
      );
      expect(hint.textContent).toContain("read_api + read_repository");
      expect(panel.getAttribute("data-git-vendor")).toBe("gitlab");

      vendor.value = "gitea";
      expect(api.docSyncGitVendorUi()).toBe("gitea");
      expect(wrap.hidden).toBe(false);
      expect(base.placeholder).toBe(
        "https://gitea.example.org or http://192.168.x.x:3000",
      );
      expect(hint.textContent).toContain("Repository: Read");
      expect(panel.getAttribute("data-git-vendor")).toBe("gitea");

      // A GitLab URL must never be submitted as GitHub.
      vendor.value = "gitlab";
      api.docSyncGitVendorUi();
      base.value = "https://gitlab.example.org";
      vendor.value = "github";
      api.docSyncGitVendorUi();
      expect(base.value).toBe("");

      // A GitHub Enterprise URL is cleared when switching to GitLab.
      base.value = "https://github.example.org";
      vendor.value = "gitlab";
      api.docSyncGitVendorUi();
      expect(base.value).toBe("");

      // Self-hosted hosts that do not name the selected forge are cleared too:
      // a generic instance URL must never be submitted to the wrong vendor.
      base.value = "http://192.168.1.50:3000";
      vendor.value = "github";
      api.docSyncGitVendorUi();
      expect(base.value).toBe("");

      // A URL that already belongs to the selected vendor survives.
      base.value = "https://gitea.example.org";
      vendor.value = "gitea";
      api.docSyncGitVendorUi();
      expect(base.value).toBe("https://gitea.example.org");
    } finally {
      restore();
    }
  });

  test("connecting keeps the token until success and omits a blank branch", async () => {
    const repo = new FakeElement("input");
    const branch = new FakeElement("input");
    const globs = new FakeElement("input");
    const token = new FakeElement("input");
    const interval = new FakeElement("select");
    const base = new FakeElement("input");
    const vendor = new FakeElement("select");
    const connect = new FakeElement("button");
    const restore = installFakeDom({
      "gh-repo-url": repo,
      "gh-branch": branch,
      "gh-globs": globs,
      "gh-token": token,
      "gh-interval": interval,
      "gh-base-url": base,
      "gh-vendor": vendor,
      "gh-connect-btn": connect,
    });
    const calls: Array<{ url: string; init: { method?: string; body?: string } }> = [];
    const savedFetch = globalThis.fetch;
    let responseOk = true;
    globalThis.fetch = (async (url: string, init: { method?: string; body?: string }) => {
      calls.push({ url: String(url), init });
      const body = responseOk ? '{"connection":{"id":""}}' : '{"error":"invalid repo"}';
      return { ok: responseOk, status: responseOk ? 200 : 400, text: async () => body };
    }) as unknown as typeof fetch;
    try {
      const api = evalWithCore<{ docConnectGit(): void }>(["docConnectGit"]);
      vendor.value = "github";
      globs.value = "**/*.md, **/*.pdf, **/*.txt";
      token.value = "ghp_secret";

      // Validation failure: the pasted token survives.
      repo.value = "";
      api.docConnectGit();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(token.value).toBe("ghp_secret");
      expect(calls).toHaveLength(0);

      // Daemon failure: the pasted token survives too.
      repo.value = "https://github.com/org/repo";
      responseOk = false;
      api.docConnectGit();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(token.value).toBe("ghp_secret");

      // Success: token consumed, blank branch omitted (daemon auto-detects).
      responseOk = true;
      base.value = "https://github.example.org";
      api.docConnectGit();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(token.value).toBe("");
      const create = calls.filter((call) => call.url === "/v1/sources/git").at(-1);
      const payload = JSON.parse(String(create?.init.body));
      expect(payload).toEqual({
        scopeId: "scope:private",
        vendor: "github",
        repoUrl: "https://github.com/org/repo",
        globs: ["**/*.md", "**/*.pdf", "**/*.txt"],
        autoSyncMinutes: 0,
        wikiEnabled: false,
        baseUrl: "https://github.example.org",
        token: "ghp_secret",
      });
      expect(payload.branch).toBeUndefined();

      // A real branch is still sent verbatim.
      branch.value = "release";
      token.value = "ghp_secret";
      api.docConnectGit();
      await new Promise((resolve) => setTimeout(resolve, 0));
      const branched = JSON.parse(
        String(calls.filter((call) => call.url === "/v1/sources/git").at(-1)?.init.body),
      );
      expect(branched.branch).toBe("release");
    } finally {
      globalThis.fetch = savedFetch;
      restore();
    }
  });

  test("forge_auth_failed always reads as an invalid or expired token", () => {
    const docs = evalDocuments<{
      docGitExplained(error: unknown): { title: string; fix: string; raw: string };
      docGitVendorLabel(vendor: unknown): string;
    }>(["docGitExplained", "docGitVendorLabel"]);

    const rejected = new Error("403 insufficient_scope");
    (rejected as { data?: unknown }).data = {
      error: { code: "forge_auth_failed", message: "HTTP 403 from git.example.org" },
    };
    const explained = docs.docGitExplained(rejected);
    expect(explained.title).toContain("rejected");
    expect(explained.fix.toLowerCase()).toContain("personal access token");
    // Never mistaken for a missing-scope problem.
    expect(explained.fix).not.toContain("read_api");
    expect(explained.fix).not.toContain("Code: Download");
    expect(explained.raw).toContain("403");

    const codeOnly = new Error("forbidden");
    (codeOnly as { data?: unknown }).data = { code: "forge_auth_failed" };
    expect(docs.docGitExplained(codeOnly).title).toContain("rejected");

    // A server-provided explanation wins when no auth code is raised.
    const explainedByServer = new Error("boom");
    (explainedByServer as { data?: unknown }).data = {
      error: { explained: { title: "Server title", fix: "Server fix", raw: "raw" } },
    };
    expect(docs.docGitExplained(explainedByServer).title).toBe("Server title");

    // Unknown forges are rendered safely, never relabelled as GitHub.
    expect(docs.docGitVendorLabel("bitbucket")).toBe("bitbucket");
    expect(docs.docGitVendorLabel("")).toBe("git");
    expect(docs.docGitVendorLabel("GITLAB")).toBe("GitLab");
  });

  test("connector secrets leave the DOM after a successful connect and 404 stays quiet", async () => {
    const select = new FakeElement("select");
    select.value = "paperless-ngx";
    const name = new FakeElement("input");
    const interval = new FakeElement("select");
    const connect = new FakeElement("button");
    const secret = new FakeElement("input");
    const list = new FakeElement("div");
    const restore = installFakeDom({
      "conn-plugin": select,
      "conn-name": name,
      "conn-interval": interval,
      "conn-connect-btn": connect,
      "conn-list": list,
    });
    const calls: Array<{ url: string; init: { body?: string } }> = [];
    const savedFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string, init: { body?: string }) => {
      calls.push({ url: String(url), init });
      if (String(url).startsWith("/v1/sources/connectors?scope=")) {
        return { ok: false, status: 404, text: async () => '{"error":"not found"}' };
      }
      return { ok: true, status: 200, text: async () => '{"source":{"id":"c1"}}' };
    }) as unknown as typeof fetch;
    try {
      const api = evalWithCore<{
        connPlugins: unknown[];
        connFieldNodes: unknown[];
        connConnect(): void;
        loadConnectorSources(): void;
      }>(["connPlugins", "connFieldNodes", "connConnect", "loadConnectorSources"]);
      api.connPlugins.push({
        id: "paperless-ngx",
        label: "Paperless-ngx",
        description: "Paperless-ngx documents",
        configSchema: [],
      });
      secret.value = "tok_live_123";
      api.connFieldNodes.push({
        key: "token",
        type: "secret",
        secret: true,
        node: secret,
      });

      api.connConnect();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(secret.value).toBe("");
      const create = calls.find((call) => call.url === "/v1/sources/connectors");
      expect(JSON.parse(String(create?.init.body)).secrets).toEqual({
        token: "tok_live_123",
      });

      // Older daemons without /v1/sources/connectors read as an empty state.
      api.loadConnectorSources();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(list.children).toHaveLength(1);
      expect(list.children[0]?.textContent).toBe(
        "No connectors available on this daemon yet.",
      );
      expect(flatten(list).map((node) => node.textContent).join(" ")).not.toContain(
        "CONNECTORS UNAVAILABLE",
      );
    } finally {
      globalThis.fetch = savedFetch;
      restore();
    }
  });

  test("never assigns markup: filenames flow through textContent only", () => {
    expect(INSPECTOR_CLIENT_JS).not.toContain(".innerHTML");
    expect(INSPECTOR_CLIENT_JS).toContain("docSafeName");
    expect(INSPECTOR_CLIENT_JS).toContain("textContent");
    expect(CLIENT_DOCUMENTS).not.toContain(".innerHTML");
  });

  test("hostile filenames survive verbatim but are only used as text", () => {
    const { docSafeName } = evalDocuments<{ docSafeName(name: unknown): string }>([
      "docSafeName",
    ]);
    const payload = `<img src=x onerror="alert(1)">.md`;
    expect(docSafeName(payload)).toBe(payload);
    expect(docSafeName("bad\u0000name\u001f.md")).toBe("badname.md");
    expect(docSafeName(undefined)).toBe("");
  });
});
