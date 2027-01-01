/**
 * Cortex Inspector — single-surface HTML/CSS/JS template.
 *
 * Rendered as one self-contained document: no build step, no client framework
 * and no CDN required for functionality (the Google Fonts link is optional
 * progressive enhancement; system fallbacks are declared first).
 */

import { randomBytes } from "node:crypto";

import { INSPECTOR_CLIENT_JS } from "./client/index.ts";
import { CORTEX_FAVICON_DATA_URI } from "./favicon.ts";
import { CORTEX_BANNER_WHITE_DATA_URI } from "./logo.ts";
import {
  WORKSHOP_UI_CSS,
  normalizeWorkshopUiLocale,
  renderWorkshopUiShell,
  workshopUiConfig,
  type WorkshopUiLocale,
  type WorkshopUiTranslations,
} from "./p53-ui.ts";
import { INSPECTOR_CSS } from "./styles.ts";

export const INSPECTOR_VERSION = "2.3.7";
export const INSPECTOR_TITLE = "Cortex Inspector";

export interface InspectorOptions {
  /** Document title. Defaults to `Cortex Inspector`. */
  title?: string;
  /** Absolute or root-relative Cortex daemon base. Defaults to same origin. */
  apiBase?: string;
  /** Scope preselected in the header. Defaults to `*` (All scopes). */
  defaultScope?: string;
  /** Optional curator token seeded into the governance header. */
  curatorToken?: string;
  /** CSP nonce reused for the inline style/script. Generated when omitted. */
  nonce?: string;
  /** Version string shown in the footer. */
  version?: string;
  /** Display locale for the workshop/Inspector labels (`en` or `de`). */
  locale?: WorkshopUiLocale | string;
  /** Injected locale catalog (flat frozen workshop keys). */
  translations?: WorkshopUiTranslations;
  /** Optional acting principal seeded into the workshop preview request. */
  actorId?: string;
  /** Optional current scope revision stamped into workshop preview requests. */
  workshopRevision?: string;
}

export interface ResolvedInspectorOptions {
  title: string;
  apiBase: string;
  defaultScope: string;
  nonce: string;
  version: string;
  curatorToken: string;
  locale: WorkshopUiLocale;
  translations: WorkshopUiTranslations;
  actorId: string;
  workshopRevision: string;
}

/**
 * Extensions the upload pickers accept: parsed document formats (Markdown,
 * Office, EPUB, structured text, XLSX/XML) plus the raster types the daemon
 * can strip and caption. One list feeds the file picker, the folder picker and
 * the hidden legacy ingest input so the three never drift apart.
 */
const UPLOAD_ACCEPT =
  ".md,.markdown,.mdx,.txt,.log,.html,.htm,.xhtml,.csv,.tsv,.tab,.pdf,.docx,.pptx,.xlsx,.xlsm,.xml,.epub,.json,.jsonl,.ndjson,.yaml,.yml,.png,.jpg,.jpeg,.webp,.gif";

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
  "`": "&#96;",
};

/** Escape a value for HTML text and double-quoted attribute contexts. */
export function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"'`]/gu, (char) => HTML_ESCAPES[char] ?? char);
}

/** Serialize config for a `<script type="application/json">` island. */
export function serializeInspectorConfig(config: Record<string, unknown>): string {
  return JSON.stringify(config).replace(/[<>&\u2028\u2029]/gu, (char) => {
    switch (char) {
      case "<":
        return "\\u003c";
      case ">":
        return "\\u003e";
      case "&":
        return "\\u0026";
      case "\u2028":
        return "\\u2028";
      default:
        return "\\u2029";
    }
  });
}

/** Fresh CSP nonce for one rendered document. */
export function createInspectorNonce(): string {
  return randomBytes(18).toString("base64url");
}

export function normalizeApiBase(apiBase: string | undefined): string {
  if (!apiBase) return "";
  return apiBase.trim().replace(/\/+$/u, "");
}

function connectOrigins(apiBase: string): string[] {
  if (!apiBase) return ["'self'"];
  try {
    const url = new URL(apiBase, "http://localhost");
    if (url.origin === "http://localhost") return ["'self'"];
    return ["'self'", url.origin];
  } catch {
    return ["'self'"];
  }
}

export interface InspectorCspOptions {
  apiBase?: string;
  nonce: string;
}

/** Content-Security-Policy for the inspector document. */
export function inspectorContentSecurityPolicy(options: InspectorCspOptions): string {
  const apiBase = normalizeApiBase(options.apiBase);
  return [
    "default-src 'self'",
    `script-src 'nonce-${options.nonce}'`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    `connect-src ${connectOrigins(apiBase).join(" ")}`,
    "img-src 'self' data:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

/** Resolve options into the exact values embedded in the document. */
export function resolveInspectorOptions(
  options: InspectorOptions = {},
): ResolvedInspectorOptions {
  const nonce = /^[A-Za-z0-9_-]{8,}$/u.test(options.nonce ?? "")
    ? (options.nonce as string)
    : createInspectorNonce();
  const translations =
    options.translations && typeof options.translations === "object"
      ? { ...options.translations }
      : {};
  return {
    title: options.title?.trim() || INSPECTOR_TITLE,
    apiBase: normalizeApiBase(options.apiBase),
    defaultScope: options.defaultScope?.trim() || "*",
    curatorToken: options.curatorToken ?? "",
    nonce,
    version: options.version?.trim() || INSPECTOR_VERSION,
    locale: normalizeWorkshopUiLocale(options.locale),
    translations,
    actorId: typeof options.actorId === "string" ? options.actorId.trim() : "",
    workshopRevision:
      typeof options.workshopRevision === "string" ? options.workshopRevision.trim() : "",
  };
}

export function renderInspectorHtml(options: InspectorOptions = {}): string {
  const resolved = resolveInspectorOptions(options);
  const title = escapeHtml(resolved.title);
  const nonce = escapeHtml(resolved.nonce);
  const config = serializeInspectorConfig({
    apiBase: resolved.apiBase,
    defaultScope: resolved.defaultScope,
    curatorToken: resolved.curatorToken,
    title: resolved.title,
    version: resolved.version,
    locale: resolved.locale,
    workshopUi: workshopUiConfig(
      resolved.locale,
      resolved.translations,
      resolved.actorId,
      resolved.workshopRevision,
    ),
  });
  const version = escapeHtml(resolved.version);
  const workshopUiMarkup = renderWorkshopUiShell({
    locale: resolved.locale,
    translations: resolved.translations,
  });
  const defaultIsAll = resolved.defaultScope === "*";
  const scopeOptions = [
    `<option value="*"${defaultIsAll ? " selected" : ""}>All scopes</option>`,
    defaultIsAll
      ? ""
      : `<option value="${escapeHtml(resolved.defaultScope)}" selected>${escapeHtml(resolved.defaultScope)}</option>`,
  ].join("");

  return `<!doctype html>
<html lang="${resolved.locale}" data-surface="cortex-inspector">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="color-scheme" content="dark" />
<meta name="description" content="Cortex Inspector — upload documents, connect Git repositories (GitHub, GitLab, Gitea) and plugins, explore the connected knowledge graph, mint scoped API keys and audit the signed evidence chain." />
<title>${title}</title>
<link rel="icon" type="image/svg+xml" href="${CORTEX_FAVICON_DATA_URI}" />
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&amp;family=JetBrains+Mono:wght@400;500;600&amp;display=swap" rel="stylesheet" />
<style nonce="${nonce}">${INSPECTOR_CSS}${WORKSHOP_UI_CSS}</style>
</head>
<body>
<a class="skip-link" href="#main">Skip to content</a>
<h1 class="visually-hidden">${title}</h1>

<header class="topbar">
  <a class="brand" href="#main" aria-label="${title}">
    <img class="brand__logo" src="${CORTEX_BANNER_WHITE_DATA_URI}" alt="Cortex" />
  </a>
  <nav class="nav" role="tablist" aria-label="Inspector views">
    <button class="nav__item is-active" type="button" role="tab" id="tab-graph" data-view="graph" aria-controls="view-graph" aria-selected="true" tabindex="0">Graph</button>
    <button class="nav__item" type="button" role="tab" id="tab-documents" data-view="documents" aria-controls="view-documents" aria-selected="false" tabindex="-1">Documents</button>
    <button class="nav__item" type="button" role="tab" id="tab-keys" data-view="keys" aria-controls="view-keys" aria-selected="false" tabindex="-1">API Keys</button>
    <button class="nav__item" type="button" role="tab" id="tab-advanced" data-view="advanced" aria-controls="view-advanced" aria-selected="false" tabindex="-1">Advanced</button>
  </nav>
  <div class="topbar-stats" id="graph-stats" aria-label="Graph counters">
    <span class="stat-compact" data-stat="documents">
      <span class="stat__label">Documents</span>
      <span class="stat__value" id="stat-documents">—</span>
    </span>
    <span class="stat-compact" data-stat="entities">
      <span class="stat__label">Entities</span>
      <span class="stat__value" id="stat-entities">—</span>
    </span>
    <span class="stat-compact" data-stat="relations" title="Total relations in this graph (including co-occurrences)">
      <span class="stat__label">Relations</span>
      <span class="stat__value" id="stat-relations" title="Total relations in this graph (including co-occurrences)">—</span>
    </span>
    <button class="stats-more" type="button" id="graph-stats-more-btn" aria-expanded="false" aria-controls="graph-stats-popover" aria-haspopup="true">More <span aria-hidden="true">▾</span></button>
    <div class="stats-popover" id="graph-stats-popover" role="dialog" aria-label="Graph counter detail" hidden>
      <div class="stats-popover__grid">
        <div class="stat"><div class="stat__label">Documents</div><div class="stat__value" id="stat-pop-documents">—</div></div>
        <div class="stat"><div class="stat__label">Evidence</div><div class="stat__value" id="stat-pop-evidence">—</div></div>
        <div class="stat"><div class="stat__label">Beliefs</div><div class="stat__value" id="stat-pop-beliefs">—</div></div>
        <div class="stat"><div class="stat__label">Entities</div><div class="stat__value" id="stat-pop-entities">—</div></div>
        <div class="stat" title="Total relations in this graph (including co-occurrences)"><div class="stat__label">Relations</div><div class="stat__value" id="stat-pop-relations" title="Total relations in this graph (including co-occurrences)">—</div></div>
        <div class="stat"><div class="stat__label">Connected entities</div><div class="stat__value" id="stat-pop-connected">—</div></div>
        <div class="stat"><div class="stat__label">Communities</div><div class="stat__value" id="stat-pop-communities">—</div></div>
      </div>
      <div class="stats-popover__tier" id="graph-stats-tier">
        <p class="eyebrow">GRAPH READINESS (TIER D)</p>
        <p class="small muted" id="graph-stats-tier-label">Tier D status unknown — this daemon does not report enrichment coverage yet.</p>
      </div>
    </div>
  </div>
  <span class="scope-indicator" id="scope-indicator" role="status" aria-live="polite" title="Showing the merged core graph across every scope" hidden>All scopes</span>
  <div class="topbar__side">
    <button class="btn btn--small btn--ghost" type="button" id="ui-signout-btn" hidden>Sign out</button>
    <button class="stack-lights" id="stack-lights" type="button" aria-expanded="false" aria-controls="stack-drawer" aria-label="Stack capabilities">
      <span class="light" id="light-rerank" data-active="false">
        <span class="light__dot" aria-hidden="true"></span>
        <span class="light__label">Rerank</span>
        <span class="light__tag" id="light-rerank-mode">Off</span>
      </span>
      <span class="light" id="light-embeddings" data-active="false">
        <span class="light__dot" aria-hidden="true"></span>
        <span class="light__label">Embeddings</span>
      </span>
      <span class="light" id="light-llm" data-active="false">
        <span class="light__dot" aria-hidden="true"></span>
        <span class="light__label">LLM Graph</span>
        <span class="light__tag" id="light-llm-mode" hidden></span>
      </span>
      <span class="light" id="cap-vision" data-active="false" data-mode="off" title="Vision · off (vision_unconfigured)">
        <span class="light__dot" aria-hidden="true"></span>
        <span class="light__label">Vision</span>
        <span class="light__tag light__tag--vision" id="cap-vision-mode" hidden></span>
      </span>
    </button>
  </div>
</header>

<div class="topbar-dock" aria-label="Job and connection status">
  <div class="global-job-bar" id="global-job-bar" data-mode="determinate" role="status" aria-live="polite" hidden>
    <span class="global-job-bar__spinner" id="global-job-spinner" aria-hidden="true"></span>
    <span class="global-job-bar__label" id="global-job-label">Working</span>
    <span class="global-job-bar__sep" aria-hidden="true">·</span>
    <span class="global-job-bar__percent" id="global-job-percent">0%</span>
    <div class="global-job-bar__track" id="global-job-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" aria-label="Job progress"><span class="global-job-bar__fill" id="global-job-fill"></span></div>
    <button class="btn btn--sm btn--danger global-job-bar__stop" type="button" id="global-job-stop" hidden>Stop</button>
    <button class="btn btn--sm btn--ghost global-job-bar__details-toggle" type="button" id="global-job-details-toggle" aria-expanded="false" aria-controls="global-job-details">Details ▾</button>
  </div>
  <div class="global-job-details" id="global-job-details" aria-label="Job detail" hidden>
    <dl class="global-job-details__grid">
      <div class="global-job-details__row"><dt>Chunks</dt><dd id="global-job-detail-chunks">—</dd></div>
      <div class="global-job-details__row"><dt>Entities</dt><dd id="global-job-detail-entities">—</dd></div>
      <div class="global-job-details__row"><dt title="Enrichment relation count excluding co-occurrences">Relations excluding co-occurrences</dt><dd id="global-job-detail-relations" title="Relations counted by enrichment, excluding co-occurrences">—</dd></div>
      <div class="global-job-details__row"><dt>Beliefs</dt><dd id="global-job-detail-beliefs">—</dd></div>
      <div class="global-job-details__row"><dt>Skipped</dt><dd id="global-job-detail-skipped">none</dd></div>
      <div class="global-job-details__row"><dt>Errors</dt><dd id="global-job-detail-errors">0</dd></div>
    </dl>
    <div class="global-jobs" id="global-jobs-history" aria-label="Durable job history">
      <div class="global-jobs__head">
        <span class="eyebrow">Job history</span>
        <button class="btn btn--sm btn--ghost" type="button" id="global-jobs-refresh">Refresh</button>
        <span class="small muted" id="global-jobs-note" role="status" aria-live="polite"></span>
      </div>
      <div id="global-jobs-list" role="list"></div>
      <div class="global-job-detail" id="global-job-detail" hidden></div>
    </div>
  </div>
  <div class="offline-banner" id="offline-banner" role="alert" hidden>
    <span class="offline-banner__dot" aria-hidden="true"></span>
    <span class="offline-banner__text" id="offline-banner-text">Daemon unreachable — what you see may be stale.</span>
    <button class="btn btn--sm" type="button" id="offline-retry">Retry</button>
  </div>
</div>

<div class="stack-drawer" id="stack-drawer" aria-label="Stack and enrichment capabilities" hidden>
  <div class="stack-drawer__inner">
    <div class="stack-drawer__head">
      <p class="eyebrow">STACK CAPABILITIES</p>
      <p class="stack-drawer__title" id="stack-tier-title">Checking capabilities…</p>
    </div>
    <p class="stack-drawer__models" id="stack-models-summary">Rerank: — · Embeddings: — · LLM: —</p>
    <div class="stack-drawer__actions">
      <label class="stack-action">
        <span class="stack-action__label">Workers</span>
        <input id="stack-enrich-concurrency" class="input input--mono input--concurrency" type="number" min="1" max="64" step="1" value="2" aria-label="Enrichment concurrency" title="Parallel enrichment workers" />
      </label>
    </div>
    <p class="small muted stack-drawer__status" id="stack-job-status" role="status" aria-live="polite"></p>
  </div>
</div>

<main id="main" class="main">

  <section class="view" id="view-documents" role="tabpanel" aria-labelledby="tab-documents" tabindex="0" hidden>
    <div class="view__head">
      <div>
        <h2 class="view__title">Documents</h2>
        <p class="view__sub">Your document library, ready to query.</p>
      </div>
      <div class="actions">
        <button class="btn btn--accent" type="button" id="docs-add-source-btn" aria-controls="docs-sources-panel" aria-expanded="false" title="Upload files or folders once to feed your graph">Upload files</button>
        <button class="btn btn--ghost" type="button" id="docs-connect-btn" aria-controls="docs-sources-panel" aria-expanded="false" title="Connect Git repos or apps to keep your graph synced">Connect source</button>
      </div>
    </div>

    <div class="docs-sources-strip" id="docs-sources-strip" aria-label="Connected sources">
      <button class="source-chip" type="button" id="docs-chip-upload" data-source-tab="upload">Files</button>
      <button class="source-chip" type="button" id="docs-chip-git" data-source-tab="git">Git repos: <span id="docs-chip-git-count">0</span></button>
      <button class="source-chip" type="button" id="docs-chip-connectors" data-source-tab="connectors">Connectors: <span id="docs-chip-conn-count">0</span></button>
    </div>

    <section class="panel docs-sources-panel" id="docs-sources-panel" aria-label="Add or manage sources" hidden>
      <div class="docs-sources-panel__head">
        <div class="docs-source-tabs" role="tablist" aria-label="Source types">
          <button class="docs-source-tab" type="button" role="tab" id="docs-tab-upload" aria-controls="docs-pane-upload" aria-selected="true" data-source-tab="upload">Upload files</button>
          <button class="docs-source-tab" type="button" role="tab" id="docs-tab-git" aria-controls="docs-pane-git" aria-selected="false" data-source-tab="git">Git repos</button>
          <button class="docs-source-tab" type="button" role="tab" id="docs-tab-connectors" aria-controls="docs-pane-connectors" aria-selected="false" data-source-tab="connectors">Connectors</button>
        </div>
        <label class="field field--inline docs-target-scope">
          <span class="field__label">Target scope</span>
          <select id="write-scope-input" class="input scope-select" aria-label="Target scope for uploads and connections">
            <option value="scope:private">scope:private</option>
          </select>
        </label>
        <button class="btn btn--ghost btn--small" type="button" id="docs-sources-close" aria-label="Close add source panel">× Done</button>
      </div>
      <div class="docs-source-panes">
        <div class="docs-source-pane" id="docs-pane-upload" role="tabpanel" aria-labelledby="docs-tab-upload">
          <section class="panel" aria-labelledby="doc-upload-title">
            <div class="panel__head">
              <h2 class="panel__title" id="doc-upload-title">Upload files</h2>
              <span class="badge badge--type">Files &amp; folders</span>
            </div>
            <div class="panel__body">
              <div class="dropzone" id="doc-drop" role="button" tabindex="0" aria-label="Drop files or folders here, or press Enter to choose files">
                <p class="dropzone__title">Drop files or folders here</p>
                <p class="small muted">Markdown · PDF · DOCX · PPTX · XLSX · XML · HTML · CSV · TXT · PNG · JPEG · WebP · GIF</p>
                <div class="actions">
                  <label class="btn" for="doc-file-input">Choose files</label>
                  <input id="doc-file-input" class="visually-hidden" type="file" multiple accept="${UPLOAD_ACCEPT}" aria-label="Choose individual files to upload" />
                  <label class="btn btn--ghost" for="doc-folder-input">Choose folder</label>
                  <input id="doc-folder-input" class="visually-hidden" type="file" multiple webkitdirectory accept="${UPLOAD_ACCEPT}" aria-label="Choose a folder to upload" />
                </div>
              </div>
              <p class="dropzone__summary" id="doc-selection" role="status" aria-live="polite">No files selected</p>
              <label class="field">
                <span class="field__label">Target scope</span>
                <select id="upload-target-scope" class="input scope-select" aria-label="Scope to upload into">
                  <option value="scope:private">scope:private</option>
                </select>
              </label>
              <label class="switch">
                <input id="doc-chunk" type="checkbox" checked />
                <span class="switch__track" aria-hidden="true"></span>
                <span class="switch__label">Split long files into chunks</span>
              </label>
              <label class="switch">
                <input id="doc-dedupe-content" type="checkbox" />
                <span class="switch__track" aria-hidden="true"></span>
                <span class="switch__label">Skip duplicate text across files</span>
              </label>
              <div class="toolbar">
                <button class="btn btn--accent" type="button" id="doc-upload-start" data-requires-write="self" disabled>Upload</button>
                <button class="btn btn--sm btn--danger" type="button" id="doc-upload-stop" data-requires-write="self" hidden>Stop</button>
              </div>
              <div class="progress" id="doc-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" aria-label="Upload progress">
                <span class="progress__bar" id="doc-progress-bar"></span>
              </div>
              <p class="small muted" id="doc-progress-label" role="status" aria-live="polite">No upload running</p>
              <div class="sync-result" id="doc-upload-result"></div>
              <details class="details">
                <summary>Server directory import</summary>
                <div class="details__body">
                  <label class="field">
                    <span class="field__label">Allowlisted directory</span>
                    <input id="doc-dir-path" class="input input--mono" value="/data/imports" spellcheck="false" autocomplete="off" aria-label="Server directory to import" />
                  </label>
                  <p class="small muted">Allowed roots: <span class="mono">/data</span>, <span class="mono">/data/imports</span> and <span class="mono">CORTEX_INGEST_DIR</span>.</p>
                  <div class="toolbar">
                    <button class="btn" type="button" id="doc-dir-start" data-requires-write="true">Import directory</button>
                  </div>
                </div>
              </details>
            </div>
          </section>
        </div>

        <div class="docs-source-pane" id="docs-pane-git" role="tabpanel" aria-labelledby="docs-tab-git" hidden>
          <section class="panel" aria-labelledby="gh-title">
            <div class="panel__head">
              <h2 class="panel__title" id="gh-title">Git repositories (GitHub · GitLab · Gitea)</h2>
              <span class="badge badge--type">Auto-ingest</span>
            </div>
            <div class="panel__body">
              <div class="toolbar">
                <label class="field" style="flex:0 1 150px">
                  <span class="field__label">Forge</span>
                  <select id="gh-vendor" class="input">
                    <option value="github">GitHub</option>
                    <option value="gitlab">GitLab</option>
                    <option value="gitea">Gitea</option>
                  </select>
                </label>
                <label class="field" id="gh-base-url-wrap" style="flex:1 1 220px">
                  <span class="field__label">Instance URL (optional)</span>
                  <input id="gh-base-url" class="input input--mono" placeholder="https://github.example.org (optional — leave blank for github.com)" autocomplete="off" spellcheck="false" />
                </label>
              </div>
              <p class="scope-hint" id="gh-scope-hint" role="note">Fine-grained: Contents (Read-only) + Metadata (Read-only). Wikis need classic repo scope.</p>
              <label class="field">
                <span class="field__label">Repository URL</span>
                <input id="gh-repo-url" class="input" placeholder="https://github.com/owner/repo" autocomplete="off" spellcheck="false" />
              </label>
              <div class="toolbar">
                <label class="field" style="flex:1 1 120px">
                  <span class="field__label">Branch</span>
                  <input id="gh-branch" class="input input--mono" placeholder="Auto (default branch)" autocomplete="off" spellcheck="false" />
                </label>
                <label class="field" style="flex:1 1 160px">
                  <span class="field__label">Auto-sync</span>
                  <select id="gh-interval" class="input">
                    <option value="0">Manual only</option>
                    <option value="15">Every 15 minutes</option>
                    <option value="60">Every hour</option>
                    <option value="360">Every 6 hours</option>
                    <option value="1440">Every day</option>
                  </select>
                </label>
              </div>
              <div class="toolbar gh-scope-target">
                <label class="field" style="flex:1 1 220px">
                  <span class="field__label">Target scope</span>
                  <select id="git-target-scope" class="input scope-select" aria-label="Scope to connect this repository into">
                    <option value="scope:private">scope:private</option>
                  </select>
                </label>
                <label class="switch switch--sm">
                  <input id="gh-create-scope" type="checkbox" />
                  <span class="switch__track" aria-hidden="true"></span>
                  <span class="switch__label">Auto-create scope on connect</span>
                </label>
                <button class="btn btn--small" type="button" id="gh-create-scope-btn">Create scope now</button>
              </div>
              <label class="field">
                <span class="field__label">Glob filters</span>
                <input id="gh-globs" class="input input--mono" value="**/*.md, **/*.pdf, **/*.txt" autocomplete="off" spellcheck="false" />
              </label>
              <label class="field">
                <span class="field__label">Personal access token (optional)</span>
                <input id="gh-token" class="input input--mono" type="password" autocomplete="off" spellcheck="false" placeholder="ghp_… · stored encrypted" />
              </label>
              <label class="switch switch--sm">
                <input id="gh-wiki-enabled" type="checkbox" />
                <span class="switch__track" aria-hidden="true"></span>
                <span class="switch__label">Include wiki</span>
              </label>
              <div class="toolbar">
                <button class="btn" type="button" id="gh-verify-btn">Test token</button>
                <button class="btn" type="button" id="gh-browse-btn">Browse repos</button>
                <button class="btn btn--accent" type="button" id="gh-connect-btn" data-requires-write="true">Connect repository</button>
              </div>
              <div class="notice" id="gh-verify-status" data-state="idle" role="status" aria-live="polite" hidden></div>
              <div class="notice notice--error" id="gh-error-notice" data-state="idle" role="alert" hidden></div>
              <div class="gh-browse-list" id="gh-browse-list"></div>
              <div class="gh-list" id="gh-list"></div>
            </div>
          </section>
        </div>

        <div class="docs-source-pane" id="docs-pane-connectors" role="tabpanel" aria-labelledby="docs-tab-connectors" hidden>
          <section class="panel" id="connectors-panel" aria-labelledby="connectors-title">
            <div class="panel__head">
              <h2 class="panel__title" id="connectors-title">Connectors (Paperless-ngx &amp; Plugins)</h2>
              <span class="badge badge--type">Opt-in</span>
            </div>
            <div class="panel__body">
              <div class="connectors-grid">
                <div class="connector-form">
                  <label class="field">
                    <span class="field__label">Plugin</span>
                    <select id="conn-plugin" class="input">
                      <option value="">No connector plugins on this daemon</option>
                    </select>
                  </label>
                  <p class="small muted" id="conn-plugin-desc">Connector plugins are discovered from the daemon — nothing is loaded until one is configured.</p>
                  <div class="toolbar">
                    <label class="field" style="flex:1 1 180px">
                      <span class="field__label">Connection name</span>
                      <input id="conn-name" class="input" placeholder="Paperless-ngx" autocomplete="off" spellcheck="false" />
                    </label>
                    <label class="field" style="flex:0 1 180px">
                      <span class="field__label">Auto-sync</span>
                      <select id="conn-interval" class="input">
                        <option value="0">Manual only</option>
                        <option value="15">Every 15 minutes</option>
                        <option value="60">Every hour</option>
                        <option value="360">Every 6 hours</option>
                        <option value="1440">Every day</option>
                      </select>
                    </label>
                  </div>
                  <div class="conn-fields" id="conn-fields"></div>
                  <div class="toolbar">
                    <button class="btn" type="button" id="conn-verify-btn">Test connection</button>
                    <button class="btn btn--accent" type="button" id="conn-connect-btn" data-requires-write="true">Connect</button>
                  </div>
                  <div class="notice" id="conn-verify-status" data-state="idle" role="status" aria-live="polite" hidden></div>
                </div>
                <div class="connector-list" id="conn-list"></div>
              </div>
            </div>
          </section>
        </div>
      </div>
    </section>

    <section class="panel" aria-labelledby="docs-list-title">
      <div class="panel__head">
        <h2 class="panel__title" id="docs-list-title">Ingested documents</h2>
        <span class="small muted" id="docs-count">—</span>
      </div>
      <div class="panel__body">
        <div class="coverage-banner" id="docs-coverage-banner" data-state="loading" aria-live="polite">
          <div class="coverage-banner__head">
            <div class="coverage-banner__status">
              <p class="coverage-banner__title" id="docs-coverage-title">Checking Tier D coverage…</p>
              <p class="coverage-banner__meta small muted" id="docs-coverage-hint"></p>
            </div>
            <span class="coverage-banner__percent" id="docs-coverage-percent" data-state="unknown">—</span>
          </div>
          <div class="progress coverage-banner__bar" id="docs-coverage-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" aria-label="Tier D corpus coverage">
            <span class="progress__bar" id="docs-coverage-bar-fill"></span>
          </div>
          <div class="coverage-banner__actions">
            <button class="btn btn--accent btn--small" type="button" id="docs-close-gaps-btn" data-requires-write="self" hidden>Enrich gaps</button>
            <button class="btn btn--small" type="button" id="docs-reembed-btn" data-requires-write="self" hidden>Backfill embeddings</button>
            <button class="btn btn--sm btn--danger" type="button" id="docs-job-stop-btn" hidden>Stop</button>
          </div>
        </div>
        <div class="coverage-banner coverage-banner--vision" id="docs-vision-coverage" data-state="unknown" aria-live="polite" hidden>
          <div class="coverage-banner__head">
            <div class="coverage-banner__status">
              <p class="coverage-banner__title" id="docs-vision-coverage-title">Image captions</p>
              <p class="coverage-banner__meta small muted" id="docs-vision-coverage-hint"></p>
            </div>
            <span class="coverage-banner__percent" id="docs-vision-coverage-percent" data-state="unknown">—</span>
          </div>
          <div class="coverage-banner__actions">
            <button class="btn btn--small" type="button" id="doc-vision-start" data-requires-write="self" hidden>Caption images</button>
            <button class="btn btn--small" type="button" id="doc-vision-retry-failed" data-requires-write="self" hidden>Retry failed</button>
            <button class="btn btn--sm btn--danger" type="button" id="doc-vision-stop" data-requires-write="self" hidden>Stop</button>
          </div>
        </div>
        <div class="toolbar">
          <label class="field" style="flex:1 1 240px">
            <span class="field__label">Search</span>
            <input id="docs-search" class="input" placeholder="Search documents" autocomplete="off" />
          </label>
          <label class="field">
            <span class="field__label">Source</span>
            <select id="docs-filter" class="input">
              <option value="all">All sources</option>
              <option value="upload">Uploads</option>
              <option value="github">GitHub</option>
              <option value="gitlab">GitLab</option>
              <option value="gitea">Gitea</option>
              <option value="paperless-ngx">Paperless-ngx</option>
              <option value="web-crawl">Web crawl</option>
              <option value="webdav">WebDAV</option>
              <option value="nextcloud">Nextcloud</option>
              <option value="dropbox">Dropbox</option>
              <option value="gdrive">Google Drive</option>
              <option value="onedrive">OneDrive</option>
              <option value="sharepoint">SharePoint</option>
              <option value="youtube">YouTube</option>
              <option value="notion">Notion</option>
              <option value="slack">Slack</option>
              <option value="s3">S3 / MinIO / R2</option>
              <option value="linear">Linear</option>
              <option value="api">API</option>
            </select>
          </label>
          <label class="field">
            <span class="field__label">Tier</span>
            <select id="docs-tier-filter" class="input">
              <option value="all">All tiers</option>
              <option value="unenriched">Needs Tier D</option>
              <option value="tier_d">Tier D (LLM)</option>
              <option value="partial">Partial Tier D</option>
              <option value="embedded">Tier C (Embedded)</option>
              <option value="basic">Tier A/B (Basic)</option>
              <option value="skipped_low_signal">Low-signal skipped</option>
            </select>
          </label>
          <button class="btn" type="button" id="docs-refresh">Refresh</button>
        </div>
        <div id="docs-table-host"></div>
        <div class="pagination" id="docs-pagination"></div>
      </div>
    </section>
  </section>

  <section class="view is-active" id="view-graph" role="tabpanel" aria-labelledby="tab-graph" tabindex="0">
    <div class="view__head">
      <div>
        <h2 class="view__title">Graph</h2>
        <p class="view__sub">Explore the connected core graph. Search for an entity, click a node to inspect it, and double-click to expand its neighborhood.</p>
      </div>
    </div>

    <div class="graph-shell">
      <div class="canvas-wrap">
        <canvas id="graph-canvas" role="img" aria-label="Force-directed knowledge graph of connected entities"></canvas>

        <div class="graph-hud" aria-label="Graph controls">
          <div class="graph-hud__group graph-hud__group--main">
            <div class="search-wrap">
              <input id="graph-search" class="input" placeholder="Search entities" autocomplete="off" spellcheck="false" role="combobox" aria-expanded="false" aria-controls="graph-search-results" aria-label="Search entities" />
              <div class="search-dropdown" id="graph-search-results" role="listbox" aria-label="Entity matches" hidden></div>
            </div>
            <label class="switch switch--sm">
              <input id="graph-connected-only" type="checkbox" checked />
              <span class="switch__track" aria-hidden="true"></span>
              <span class="switch__label">Connected only</span>
            </label>
            <label class="field field--inline">
              <span class="field__label">Nodes</span>
              <select id="graph-limit" class="input" style="width:auto">
                <option value="50">50</option>
                <option value="100" selected>100</option>
                <option value="200">200</option>
                <option value="350">350</option>
              </select>
            </label>
            <button class="btn" type="button" id="graph-reload">Reload</button>
            <button class="btn btn--ghost" type="button" id="graph-rebuild-btn" data-requires-write="true">Rebuild</button>
          </div>
          <div class="graph-hud__group graph-hud__group--tier">
            <span class="tier-pill" id="graph-tier-pill" data-state="unknown">Tier D status unknown</span>
            <button class="btn btn--accent btn--sm" type="button" id="graph-close-gaps-btn" data-requires-write="self" hidden>Enrich gaps</button>
            <button class="btn btn--sm" type="button" id="graph-reembed-btn" data-requires-write="self" hidden>Backfill embeddings</button>
          </div>
        </div>

        <div class="graph-activity" id="graph-activity" role="status" aria-live="polite" hidden>
          <span class="graph-activity__spinner" id="graph-activity-spinner" aria-hidden="true"></span>
          <span class="graph-activity__label" id="graph-activity-label"></span>
          <div class="graph-activity__track" id="graph-activity-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" aria-label="Graph activity progress"><div class="graph-activity__fill" id="graph-activity-fill"></div></div>
          <button class="btn btn--sm btn--danger graph-activity__stop" type="button" id="graph-activity-stop" hidden>Stop</button>
        </div>

        <div class="graph-empty-cta" id="graph-empty-cta" role="region" aria-label="Empty graph" hidden>
          <h2 class="graph-empty-cta__title" id="graph-empty-title">Your knowledge graph is empty</h2>
          <p class="graph-empty-cta__text" id="graph-empty-text">Upload files or connect a Git repository or connector to populate entities and relations immediately (Tier A–C), then enrich with an LLM for Tier D.</p>
          <div class="actions">
            <button class="btn btn--accent" type="button" id="graph-go-documents">Upload documents →</button>
            <button class="btn" type="button" id="graph-show-all-entities" hidden>Show disconnected entities</button>
          </div>
        </div>

        <div class="graph-hint" id="graph-hint">Loading graph…</div>
        <div class="graph-zoom" role="group" aria-label="Graph zoom">
          <button class="btn" type="button" id="graph-zoom-out" aria-label="Zoom out">−</button>
          <button class="btn" type="button" id="graph-zoom-reset" aria-label="Reset zoom">1:1</button>
          <button class="btn" type="button" id="graph-zoom-in" aria-label="Zoom in">+</button>
        </div>
      </div>
      <aside class="inspector" id="graph-inspector" data-open="false" aria-label="Entity inspector">
        <div class="inspector__head">
          <h2 class="panel__title" id="graph-inspector-title">Select a node</h2>
          <span class="badge badge--type" id="graph-inspector-badge">Entity</span>
          <button class="inspector__close" type="button" id="graph-inspector-close" aria-label="Close entity inspector" title="Close inspector">×</button>
        </div>
        <div class="inspector__tabs" role="tablist" aria-label="Entity inspector sections">
          <button class="inspector__tab is-active" type="button" role="tab" id="graph-inspector-tab-overview" aria-controls="graph-inspector-body" aria-selected="true" tabindex="0">Overview</button>
          <button class="inspector__tab" type="button" role="tab" id="graph-inspector-tab-timeline" aria-controls="graph-inspector-timeline-body" aria-selected="false" tabindex="-1">Timeline</button>
        </div>
        <div class="inspector__body" id="graph-inspector-body"></div>
        <div class="inspector__body inspector__body--timeline" id="graph-inspector-timeline-body" role="tabpanel" aria-labelledby="graph-inspector-tab-timeline" hidden>
          <p class="inspector__empty">Select an entity to read its bi-temporal timeline.</p>
        </div>
        <details class="provenance-section" id="provenance-section" open>
          <summary class="provenance-section__summary">Provenance · chain, mentions &amp; evidence links</summary>
          <div class="provenance-section__body" id="provenance-body">
            <p class="small muted">Select a node to inspect its derivation chain, subject mentions and evidence links.</p>
          </div>
        </details>
      </aside>
    </div>
    ${workshopUiMarkup}
  </section>

  <section class="view" id="view-keys" role="tabpanel" aria-labelledby="tab-keys" tabindex="0" hidden>
    <div class="view__head">
      <div>
        <h2 class="view__title">API Keys</h2>
        <p class="view__sub">Mint scoped keys for agents, MCP clients, and applications.</p>
      </div>
    </div>

    <div class="key-reveal" id="key-reveal" hidden>
      <div>
        <p class="eyebrow">New key · shown once</p>
        <code class="key-reveal__value" id="key-reveal-value"></code>
        <p class="small muted" style="margin:6px 0 0">Shown once — copy it now.</p>
      </div>
      <div class="actions">
        <button class="btn btn--accent btn--small" type="button" id="key-reveal-copy">Copy key</button>
        <button class="btn btn--small" type="button" id="key-reveal-dismiss">Done</button>
      </div>
    </div>

    <div class="keys-grid">
      <section class="panel" aria-labelledby="key-create-title">
        <div class="panel__head">
          <h2 class="panel__title" id="key-create-title">Create key</h2>
          <span class="badge badge--type">Least privilege</span>
        </div>
        <div class="panel__body" style="display:flex;flex-direction:column;gap:14px">
          <label class="field">
            <span class="field__label">Name</span>
            <input id="key-name" class="input" placeholder="acme-website-readonly" autocomplete="off" spellcheck="false" />
          </label>
          <div class="toolbar">
            <label class="field" style="flex:1 1 140px">
              <span class="field__label">Role</span>
              <select id="key-role" class="input">
                <option value="read">read</option>
                <option value="ingest">ingest</option>
                <option value="write">write</option>
                <option value="admin">admin</option>
              </select>
            </label>
            <label class="field" style="flex:1 1 140px">
              <span class="field__label">Scope access</span>
              <select id="key-scope-mode" class="input">
                <option value="all">All scopes</option>
                <option value="current">Current scope</option>
              </select>
            </label>
          </div>
          <div class="toolbar">
            <button class="btn btn--accent" type="button" id="key-create-btn" data-requires-write="true">Create key</button>
          </div>
        </div>
      </section>

      <section class="panel" aria-labelledby="snippet-title">
        <div class="panel__head">
          <h2 class="panel__title" id="snippet-title">Connect an agent</h2>
          <span class="badge badge--type">MCP · curl · SDK</span>
        </div>
        <div class="panel__body">
          <div id="snippet-tabs" role="tablist" aria-label="Connection snippets">
            <button type="button" class="tab-pill active" data-snippet="mcp" role="tab" aria-selected="true">MCP</button>
            <button type="button" class="tab-pill" data-snippet="curl" role="tab" aria-selected="false">curl</button>
            <button type="button" class="tab-pill" data-snippet="sdk" role="tab" aria-selected="false">SDK</button>
          </div>
          <pre id="snippet-code" class="snippet__code"></pre>
          <div class="toolbar" style="margin-top:12px">
            <button class="btn btn--small" type="button" id="snippet-copy">Copy snippet</button>
          </div>
        </div>
      </section>
    </div>

    <section class="panel" aria-labelledby="keys-list-title">
      <div class="panel__head">
        <h2 class="panel__title" id="keys-list-title">Existing keys</h2>
        <button class="btn btn--small" type="button" id="keys-refresh">Refresh</button>
      </div>
      <div class="panel__body">
        <div id="keys-list"></div>
      </div>
    </section>
  </section>

  <section class="view" id="view-advanced" role="tabpanel" aria-labelledby="tab-advanced" tabindex="0" hidden>
    <div class="view__head">
      <div>
        <h2 class="view__title">Advanced</h2>
        <p class="view__sub">Governance and assurance surfaces: recall telemetry, curator approvals, audit verification and replica sync.</p>
      </div>
    </div>

    <div class="auth-bar" aria-label="Connection and auth settings">
      <label class="field">
        <span class="field__label">Scope</span>
        <select id="scope-input" class="input scope-select" aria-label="Active scope">
          ${scopeOptions}
        </select>
      </label>
      <label class="field">
        <span class="field__label">Agent API key</span>
        <input id="api-key-input" class="input input--mono" type="password" autocomplete="off" spellcheck="false" placeholder="cortex_ro_…" aria-label="Agent API key" />
      </label>
      <label class="field">
        <span class="field__label">Curator token</span>
        <input id="curator-token-input" class="input input--mono" type="password" autocomplete="off" spellcheck="false" placeholder="human / curator key" aria-label="Curator token, separate from agent API keys" />
      </label>
      <div class="status auth-bar__status" id="status-pill" data-state="idle" role="status" aria-live="polite">
        <span class="status__dot" aria-hidden="true"></span>
        <span id="status-label">Connecting…</span>
      </div>
      <div class="tier-badge" id="tier-badge" data-tier="unknown" role="status" aria-live="polite">
        <span class="tier-badge__dot" aria-hidden="true"></span>
        <span id="tier-badge-label">Models · syncing</span>
      </div>
      <p class="capability-note" id="write-capability-note" role="note" hidden></p>
    </div>

    <div class="subtabs" role="tablist" aria-label="Advanced subviews">
      <button class="subtabs__item is-active" type="button" role="tab" id="subtab-recall" data-subview="recall" aria-controls="subview-recall" aria-selected="true" tabindex="0">Recall Playground</button>
      <button class="subtabs__item" type="button" role="tab" id="subtab-curator" data-subview="curator" aria-controls="subview-curator" aria-selected="false" tabindex="-1">Curator &amp; Claims</button>
      <button class="subtabs__item" type="button" role="tab" id="subtab-audit" data-subview="audit" aria-controls="subview-audit" aria-selected="false" tabindex="-1">Audit &amp; Sync</button>
      <button class="subtabs__item" type="button" role="tab" id="subtab-questions" data-subview="questions" aria-controls="subview-questions" aria-selected="false" tabindex="-1">Questions &amp; Readiness</button>
    </div>

    <section class="subview is-active" id="subview-recall" role="tabpanel" aria-labelledby="subtab-recall" tabindex="0">
      <form class="panel" id="recall-form">
        <div class="panel__head">
          <h2 class="panel__title">Recall request</h2>
          <span class="badge badge--type">POST /v1/recall</span>
        </div>
        <div class="panel__body">
          <div class="recall-scope-chips" id="recall-scope-chips" role="group" aria-label="Recall across all scopes or a subset">
            <button class="recall-scope-chip is-active" type="button" data-scope="*" aria-pressed="true">All scopes</button>
          </div>
          <div class="toolbar">
            <label class="field" style="flex:1 1 260px">
              <span class="field__label">Query</span>
              <input id="recall-query" class="input" placeholder="What should the institution remember?" autocomplete="off" />
            </label>
            <label class="field">
              <span class="field__label">k</span>
              <input id="recall-k" class="input input--mono" type="number" min="1" max="50" value="8" />
            </label>
            <label class="field">
              <span class="field__label">Max tokens</span>
              <input id="recall-max-tokens" class="input input--mono" type="number" min="1" max="20000" value="2000" />
            </label>
            <label class="switch switch--sm">
              <input id="recall-rerank" type="checkbox" />
              <span class="switch__track" aria-hidden="true"></span>
              <span class="switch__label">Rerank</span>
            </label>
            <button class="btn btn--accent" type="submit" id="recall-submit">Run recall</button>
          </div>
          <div class="time-travel" id="recall-time-travel" role="group" aria-label="Recall as-of time travel" style="margin-top:14px">
            <span class="field__label">As of date</span>
            <div class="pill-row" role="group" aria-label="As-of presets">
              <button class="pill is-active" type="button" data-asof-target="recall" data-asof="now" aria-pressed="true">Now</button>
              <button class="pill" type="button" data-asof-target="recall" data-asof="-7d" aria-pressed="false">−7d</button>
              <button class="pill" type="button" data-asof-target="recall" data-asof="-30d" aria-pressed="false">−30d</button>
              <button class="pill" type="button" data-asof-target="recall" data-asof="-1y" aria-pressed="false">−1y</button>
            </div>
            <div class="time-travel__row">
              <input id="asof-date" class="input input--mono input--date" type="date" aria-label="Recall beliefs valid on this date" />
              <label class="switch switch--sm">
                <input id="recall-history" type="checkbox" />
                <span class="switch__track" aria-hidden="true"></span>
                <span class="switch__label">Include history</span>
              </label>
            </div>
            <p class="asof-badge" id="asof-badge" data-state="live" role="status" aria-live="polite">Live · current knowledge</p>
          </div>
        </div>
      </form>
      <div id="recall-router-summary" class="router-summary" hidden></div>
      <div id="recall-results"></div>
      <div id="recall-telemetry" hidden></div>
      <pre id="recall-fence" class="fence" hidden></pre>
    </section>

    <section class="subview" id="subview-curator" role="tabpanel" aria-labelledby="subtab-curator" tabindex="0" hidden>
      <section class="panel" id="conflicts-card" aria-labelledby="conflicts-title">
        <div class="panel__head">
          <h2 class="panel__title" id="conflicts-title">Open conflicts</h2>
          <span class="badge badge--type">GET /v1/conflicts · POST /v1/conflicts/resolve</span>
          <button class="btn btn--small" type="button" id="conflicts-refresh">Refresh</button>
        </div>
        <div class="panel__body">
          <p class="small muted">A contradiction is one claim key asserted with different content. Each side is shown with its verified quotes, principal and standing. Resolution is a signed curator act — accept one side (promoted to accepted) or retract both, with a reason that is signed into the audit chain.</p>
          <div class="notice" id="conflicts-note" role="status" aria-live="polite" hidden></div>
          <div id="conflicts-list"></div>
        </div>
      </section>
      <div class="toolbar">
        <button class="btn" type="button" id="curator-refresh">Reload queue</button>
      </div>
      <p class="eyebrow" id="curator-note"></p>
      <div id="curator-groups"></div>
    </section>

    <section class="subview" id="subview-audit" role="tabpanel" aria-labelledby="subtab-audit" tabindex="0" hidden>
      <div class="toolbar">
        <span id="audit-verify-btn">
          <button class="btn btn--accent" type="button" id="verify-btn">Verify audit chain</button>
        </span>
        <button class="btn" type="button" id="audit-copy-proof">Copy proof JSON</button>
      </div>

      <section class="panel" id="cert-card" aria-labelledby="cert-title">
        <div class="panel__head">
          <h2 class="panel__title" id="cert-title">Deletion certificates</h2>
          <span class="badge badge--type">GET /v1/audit/deletion-certificate/:tombstoneId · POST /v1/audit/deletion-certificate/verify</span>
        </div>
        <div class="panel__body">
          <p class="small muted">A deletion certificate is a signed, content-free receipt for one tombstone: scope, value hash, tombstone signature and audit-chain state, never the deleted text. Download it for an auditor, or verify a certificate offline — no model and no network are contacted, so a read-only key is enough to verify.</p>
          <div class="sync-grid">
            <div class="sync-col">
              <h3 class="section-label">01 · Download certificate</h3>
              <label class="field">
                <span class="field__label">Tombstone ID</span>
                <input id="cert-tombstone-id" class="input input--mono" placeholder="tmb_…" autocomplete="off" spellcheck="false" />
              </label>
              <div class="toolbar">
                <button class="btn btn--accent" type="button" id="cert-download-btn">Download certificate</button>
              </div>
              <div id="cert-recent"></div>
              <div id="cert-download-result" class="sync-result"></div>
            </div>
            <div class="sync-col">
              <h3 class="section-label">02 · Verify certificate (offline)</h3>
              <label class="field">
                <span class="field__label">Certificate JSON</span>
                <textarea id="cert-verify-input" class="input input--mono" rows="7" spellcheck="false" placeholder='{"schemaVersion":1,"certificateId":"dcert_…"}'></textarea>
              </label>
              <label class="field">
                <span class="field__label">…or upload a certificate file</span>
                <input id="cert-verify-file" class="input input--mono" type="file" accept=".json,application/json" />
              </label>
              <div class="toolbar">
                <button class="btn btn--accent" type="button" id="cert-verify-btn">Verify</button>
              </div>
              <div id="cert-verify-result" class="sync-result"></div>
            </div>
          </div>
        </div>
      </section>

      <section class="panel" id="webhooks-card" aria-labelledby="webhooks-title">
        <div class="panel__head">
          <h2 class="panel__title" id="webhooks-title">Watch webhooks</h2>
          <span class="badge badge--type">GET/POST /v1/webhooks · POST /v1/webhooks/:id/test · DELETE /v1/webhooks/:id</span>
          <button class="btn btn--small" type="button" id="webhooks-refresh">Refresh</button>
        </div>
        <div class="panel__body">
          <p class="small muted">Signed HTTP callbacks for watch deltas, conflicts and sync outcomes. Deliveries carry <span class="mono">X-Cortex-Signature-256</span> when a signing secret is set; the secret is shown once on create and masked afterwards.</p>
          <div class="key-reveal webhook-reveal" id="webhook-secret-reveal" hidden>
            <div>
              <p class="eyebrow">Signing secret · shown once</p>
              <code class="key-reveal__value" id="webhook-secret-reveal-value"></code>
              <p class="small muted" style="margin:6px 0 0">Copy it into the receiver now — the daemon never returns it again.</p>
            </div>
            <div class="actions">
              <button class="btn btn--small" type="button" id="webhook-secret-dismiss">Done</button>
            </div>
          </div>
          <div class="toolbar">
            <label class="field" style="flex:1 1 260px">
              <span class="field__label">Delivery URL</span>
              <input id="webhook-url" class="input input--mono" placeholder="https://receiver.example.org/hooks/cortex" autocomplete="off" spellcheck="false" />
            </label>
            <label class="field" style="flex:0 1 180px">
              <span class="field__label">Name (optional)</span>
              <input id="webhook-name" class="input" placeholder="ops-log" autocomplete="off" spellcheck="false" />
            </label>
            <label class="field" style="flex:0 1 200px">
              <span class="field__label">Signing secret (optional)</span>
              <input id="webhook-secret" class="input input--mono" type="password" placeholder="whsec_… · stored encrypted" autocomplete="off" spellcheck="false" />
            </label>
          </div>
          <div class="field">
            <span class="field__label">Subscribed events</span>
            <div class="event-grid" id="webhook-events" role="group" aria-label="Subscribed webhook events">
              <label class="switch switch--sm"><input id="webhook-event-watch-delta" type="checkbox" checked /><span class="switch__track" aria-hidden="true"></span><span class="switch__label">watch.delta</span></label>
              <label class="switch switch--sm"><input id="webhook-event-conflict-detected" type="checkbox" /><span class="switch__track" aria-hidden="true"></span><span class="switch__label">conflict.detected</span></label>
              <label class="switch switch--sm"><input id="webhook-event-sync-completed" type="checkbox" /><span class="switch__track" aria-hidden="true"></span><span class="switch__label">sync.completed</span></label>
              <label class="switch switch--sm"><input id="webhook-event-sync-failed" type="checkbox" /><span class="switch__track" aria-hidden="true"></span><span class="switch__label">sync.failed</span></label>
            </div>
          </div>
          <div class="toolbar">
            <button class="btn btn--accent" type="button" id="webhook-create-btn" data-requires-admin="true">Add webhook</button>
            <span class="small muted" id="webhooks-admin-note" hidden></span>
          </div>
          <div class="notice" id="webhooks-note" role="status" aria-live="polite" hidden></div>
          <div id="webhooks-list"></div>
        </div>
      </section>

      <section class="panel" id="prune-card" aria-labelledby="prune-title">
        <div class="panel__head">
          <h2 class="panel__title" id="prune-title">TTL prune</h2>
          <span class="badge badge--type">POST /v1/prune · dryRun first</span>
        </div>
        <div class="panel__body">
          <p class="small muted">The sweep retracts every evidence row and belief whose declared lifetime has elapsed at the evaluation point. Pinned records are never expired, and a destructive run writes signed tombstones. Always preview first: the destructive button only appears after a dry run for the current scope and options.</p>
          <div class="toolbar">
            <label class="field" style="flex:0 1 170px">
              <span class="field__label">Evaluate as of (+days)</span>
              <input id="prune-stale-days" class="input input--mono" type="number" min="0" max="3650" step="1" value="0" />
            </label>
            <label class="field" style="flex:0 1 170px">
              <span class="field__label">Task TTL (days, optional)</span>
              <input id="prune-task-ttl-days" class="input input--mono" type="number" min="0" max="3650" step="1" value="0" />
            </label>
            <label class="field" style="flex:0 1 150px">
              <span class="field__label">Limit (optional)</span>
              <input id="prune-limit" class="input input--mono" type="number" min="0" step="1" value="0" />
            </label>
            <label class="switch switch--sm">
              <input id="prune-hard-forget" type="checkbox" />
              <span class="switch__track" aria-hidden="true"></span>
              <span class="switch__label">Hard forget evidence</span>
            </label>
          </div>
          <label class="field">
            <span class="field__label">Operator note (optional — the daemon signs <span class="mono">ttl_expired</span>)</span>
            <input id="prune-reason" class="input" placeholder="quarterly retention sweep" autocomplete="off" spellcheck="false" />
          </label>
          <div class="toolbar">
            <button class="btn" type="button" id="prune-dry-run-btn">Preview prune (dry run)</button>
            <button class="btn btn--danger" type="button" id="prune-execute-btn" data-requires-write="self" hidden>Run destructive prune</button>
          </div>
          <div class="prune-warning" id="prune-warning" role="alert" hidden></div>
          <div id="prune-preview" class="sync-result"></div>
        </div>
      </section>

      <section class="panel" id="sync-panel" aria-labelledby="sync-panel-title">
        <div class="panel__head">
          <h2 class="panel__title" id="sync-panel-title">Replica sync · signed bundles</h2>
          <span class="badge badge--type">GET /v1/sync/export · POST /v1/sync/import</span>
        </div>
        <div class="panel__body sync-grid">
          <div class="sync-col">
            <h3 class="section-label">01 · Export preview</h3>
            <p class="small muted">Signed <span class="mono">SyncBundle</span> for the active scope. Endpoint URLs and keys are never included.</p>
            <label class="field">
              <span class="field__label">Since seq</span>
              <input id="sync-since" class="input input--mono" type="number" min="0" step="1" value="0" />
            </label>
            <div class="toolbar">
              <span id="sync-export-btn">
                <button class="btn" type="button" id="sync-export">Preview export bundle</button>
              </span>
            </div>
            <div id="sync-export-result" class="sync-result"></div>
          </div>
          <div class="sync-col">
            <h3 class="section-label">02 · Import peer bundle</h3>
            <p class="small muted">Paste a <span class="mono">SyncBundle</span> from a peer replica. Tombstones win.</p>
            <label class="field">
              <span class="field__label">Peer bundle JSON</span>
              <textarea id="sync-bundle-input" class="input input--mono" rows="7" spellcheck="false" placeholder='{"scopeId":"scope:private","evidence":[],"beliefs":[],"tombstones":[]}'></textarea>
            </label>
            <div class="toolbar">
              <span id="sync-import-btn">
                <button class="btn btn--accent" type="button" id="sync-import" data-requires-admin="true">Import &amp; merge bundle</button>
              </span>
            </div>
            <div id="sync-import-result" class="sync-result"></div>
          </div>
        </div>
      </section>

      <div id="sync-result" class="sync-result"></div>
      <div id="sync-receipts"></div>

      <div class="sync-grid">
        <section class="panel" aria-labelledby="swarm-work-title">
          <div class="panel__head">
            <h2 class="panel__title" id="swarm-work-title">Swarm work orders</h2>
            <span class="badge badge--type">IDs</span>
          </div>
          <div class="panel__body" id="swarm-work"></div>
        </section>
        <section class="panel" aria-labelledby="swarm-watch-title">
          <div class="panel__head">
            <h2 class="panel__title" id="swarm-watch-title">Swarm watches</h2>
            <span class="badge badge--type">IDs</span>
          </div>
          <div class="panel__body" id="swarm-watch"></div>
        </section>
      </div>

      <section class="panel" id="wave28-telemetry-card" aria-labelledby="wave28-telemetry-title">
        <div class="panel__head">
          <h2 class="panel__title" id="wave28-telemetry-title">Evidence Engineering</h2>
          <span id="stack-router-badge" class="pill muted" title="Zero-oracle confidence router">Router: —</span>
          <span class="badge badge--type">router · mentions · gains</span>
        </div>
        <div class="panel__body">
          <p class="small muted">Zero-oracle confidence router, subject-mention classes, evidence links, semantic gain edges, claim facets and accountable abstentions. Refreshed with the audit run.</p>
          <div id="wave28-telemetry-body" class="kv-grid"></div>
        </div>
      </section>

      <div id="audit-results"></div>
    </section>

    <section class="subview" id="subview-questions" role="tabpanel" aria-labelledby="subtab-questions" tabindex="0" hidden>
      <section class="panel" aria-labelledby="questions-title">
        <div class="panel__head">
          <h2 class="panel__title" id="questions-title">Questions &amp; learning readiness</h2>
          <span class="badge badge--type">GET /v1/questions · GET /v1/jobs · POST /v1/pages/:slug/refresh</span>
          <button class="btn btn--small" type="button" id="questions-refresh-btn">Refresh</button>
        </div>
        <div class="panel__body">
          <p class="small muted">Scope: <span id="questions-scope-label" class="mono">—</span></p>
          <div id="questions-readiness" class="kv-grid">
            <div><span class="kv-key">Readiness state</span> <span id="questions-readiness-state" data-state="unknown" class="mono">unknown</span></div>
            <div id="questions-readiness-details"></div>
            <div id="questions-readiness-reasons" class="small muted"></div>
          </div>
          <div class="toolbar" id="questions-list" role="list" aria-label="Maintained questions"></div>
          <div class="questions-detail">
            <h3 id="questions-detail-title">—</h3>
            <p class="small muted">Scope <span id="questions-detail-scope" class="mono">—</span> · Revision <span id="questions-detail-revision" class="mono">—</span> · Preview <span id="questions-detail-preview-revision" class="mono">—</span> · Status <span id="questions-detail-status">—</span></p>
            <div class="toolbar">
              <button class="btn" type="button" id="questions-preview-btn">Preview changes</button>
              <button class="btn btn--accent" type="button" id="questions-apply-btn" data-requires-write="true" disabled aria-disabled="true">Apply refresh</button>
            </div>
            <div id="questions-dirty-region" hidden>
              <h4>Dirty sections</h4>
              <ul id="questions-dirty-list"></ul>
            </div>
            <div id="questions-sections"></div>
            <div id="questions-citations" class="citations"></div>
            <p class="notice" id="questions-status" role="status" aria-live="polite" aria-atomic="true" tabindex="-1"></p>
          </div>
        </div>
      </section>
    </section>
  </section>

</main>

<footer class="footer">
  <span>Cortex Inspector · v${version} · read-only by default</span>
  <span>API <span id="api-base-label">same origin</span> · human governance is off-agent by design</span>
</footer>

<div class="toast" id="toast" role="status" aria-live="polite"></div>

<dialog class="dialog" id="confirm-dialog" aria-labelledby="confirm-title">
  <form method="dialog" class="dialog__form">
    <p class="eyebrow" id="confirm-eyebrow">Confirm</p>
    <h2 class="dialog__title" id="confirm-title">Confirm</h2>
    <div class="dialog__body" id="confirm-body"></div>
    <label class="field" id="confirm-reason-wrap" hidden>
      <span class="field__label" id="confirm-reason-label">Reason (signed into the audit chain)</span>
      <textarea id="confirm-reason" class="input" rows="3" spellcheck="false"></textarea>
    </label>
    <div class="dialog__actions">
      <button class="btn" type="button" id="confirm-cancel">Cancel</button>
      <button class="btn btn--danger" type="button" id="confirm-ok">Confirm</button>
    </div>
  </form>
</dialog>

<div hidden aria-hidden="true">
  <span id="connection-status" data-state="idle"><span id="connection-text"></span></span>
  <span id="model-tier" data-tier="unknown"><span id="model-tier-label"></span></span>
  <input id="curator-token" type="password" tabindex="-1" aria-hidden="true" />
  <datalist id="scope-list"></datalist>
  <input id="entity-search" tabindex="-1" aria-hidden="true" />
  <div id="graph-asof-results"></div>
  <div id="cluster-panel">
    <span id="cluster-mode-badge"></span>
    <div id="cluster-summary"></div>
  </div>
  <input id="recall-as-of" type="date" tabindex="-1" aria-hidden="true" />
  <span id="recall-asof-badge" data-state="live"></span>
  <div id="sync-bundle"></div>
  <button id="confirm-accept" type="button"></button>
  <div id="ingest-drop"></div>
  <input id="ingest-file-input" type="file" multiple webkitdirectory accept="${UPLOAD_ACCEPT}" tabindex="-1" aria-hidden="true" />
  <span id="ingest-selection"></span>
  <input id="ingest-chunk" type="checkbox" tabindex="-1" aria-hidden="true" />
  <button id="ingest-start" type="button"></button>
  <button id="ingest-dir-start" type="button"></button>
  <input id="ingest-dir-path" tabindex="-1" aria-hidden="true" />
  <button id="ingest-refresh-graph" type="button"></button>
  <div id="ingest-results"></div>
  <div id="ingest-progress"><span id="ingest-progress-bar"></span></div>
  <span id="ingest-job-badge"></span>
  <span id="ingest-progress-label"></span>
  <div id="ingest-jobs"></div>
  <button id="graph-build-start" type="button"></button>
  <div id="graph-build-result"></div>
</div>

<script type="application/json" id="cortex-inspector-config">${config}</script>
<script nonce="${nonce}">${INSPECTOR_CLIENT_JS}</script>
</body>
</html>
`;
}
