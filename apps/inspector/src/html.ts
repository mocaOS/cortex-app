/**
 * Cortex Inspector — single-surface HTML/CSS/JS template.
 *
 * Rendered as one self-contained document: no build step, no client framework
 * and no CDN required for functionality (the Google Fonts link is optional
 * progressive enhancement; system fallbacks are declared first).
 */

import { randomBytes } from "node:crypto";

import { INSPECTOR_CLIENT_JS } from "./client/index.ts";
import { INSPECTOR_CSS } from "./styles.ts";

export const INSPECTOR_VERSION = "2.0.0-alpha.1";
export const INSPECTOR_TITLE = "Cortex Inspector";

export interface InspectorOptions {
  /** Document title. Defaults to `Cortex Inspector`. */
  title?: string;
  /** Absolute or root-relative Cortex daemon base. Defaults to same origin. */
  apiBase?: string;
  /** Scope preselected in the header. Defaults to `scope:private`. */
  defaultScope?: string;
  /** Optional curator token seeded into the governance header. */
  curatorToken?: string;
  /** CSP nonce reused for the inline style/script. Generated when omitted. */
  nonce?: string;
  /** Version string shown in the footer. */
  version?: string;
}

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

function normalizeApiBase(apiBase: string | undefined): string {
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
export function resolveInspectorOptions(options: InspectorOptions = {}): Required<
  Pick<InspectorOptions, "title" | "apiBase" | "defaultScope" | "nonce" | "version">
> & { curatorToken: string } {
  const nonce = /^[A-Za-z0-9_-]{8,}$/u.test(options.nonce ?? "")
    ? (options.nonce as string)
    : createInspectorNonce();
  return {
    title: options.title?.trim() || INSPECTOR_TITLE,
    apiBase: normalizeApiBase(options.apiBase),
    defaultScope: options.defaultScope?.trim() || "scope:private",
    curatorToken: options.curatorToken ?? "",
    nonce,
    version: options.version?.trim() || INSPECTOR_VERSION,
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
  });
  const version = escapeHtml(resolved.version);

  return `<!doctype html>
<html lang="en" data-surface="cortex-inspector">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="color-scheme" content="dark" />
<meta name="description" content="Inspect, audit, govern and verify an institutional knowledge graph: evidence lineage, curator approvals, recall telemetry and the signed audit chain." />
<title>${title}</title>
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link href="https://fonts.googleapis.com/css2?family=Inter+Tight:wght@400;500;600;700&amp;family=JetBrains+Mono:wght@400;500;600&amp;display=swap" rel="stylesheet" />
<style nonce="${nonce}">${INSPECTOR_CSS}</style>
</head>
<body>
<a class="skip-link" href="#main">Skip to content</a>
<header class="topbar">
  <div class="brand">
    <span class="brand__mark" aria-hidden="true"></span>
    <div>
      <p class="eyebrow">CORTEX / INSTITUTIONAL MEMORY</p>
      <h1 class="brand__title">Inspector<span>.</span></h1>
    </div>
  </div>
  <div class="topbar__controls">
    <label class="field">
      <span class="field__label">Scope</span>
      <input id="scope-input" class="input input--mono input--scope" list="scope-list" autocomplete="off" spellcheck="false" aria-label="Active scope" />
      <datalist id="scope-list"></datalist>
    </label>
    <label class="field">
      <span class="field__label">Curator token</span>
      <input id="curator-token" class="input input--mono input--token" type="password" autocomplete="off" spellcheck="false" placeholder="human / curator key" aria-label="Curator token, separate from agent API keys" />
    </label>
    <div class="tier-badge" id="model-tier" data-tier="unknown" role="status" aria-live="polite">
      <span class="tier-badge__dot" aria-hidden="true"></span>
      <span id="model-tier-label">MODELS · SYNCING</span>
    </div>
    <div class="status" id="connection-status" data-state="idle" role="status">
      <span class="status__dot" aria-hidden="true"></span>
      <span id="connection-text">DISCONNECTED</span>
    </div>
  </div>
</header>

<nav class="tabs" role="tablist" aria-label="Inspector views">
  <button class="tab" role="tab" id="tab-graph" aria-controls="view-graph" aria-selected="true" tabindex="0" data-view="graph"><span class="tab__index">01</span>Graph &amp; Lineage</button>
  <button class="tab" role="tab" id="tab-curator" aria-controls="view-curator" aria-selected="false" tabindex="-1" data-view="curator"><span class="tab__index">02</span>Curator Queue</button>
  <button class="tab" role="tab" id="tab-recall" aria-controls="view-recall" aria-selected="false" tabindex="-1" data-view="recall"><span class="tab__index">03</span>Recall Telemetry</button>
  <button class="tab" role="tab" id="tab-audit" aria-controls="view-audit" aria-selected="false" tabindex="-1" data-view="audit"><span class="tab__index">04</span>Audit &amp; Swarm</button>
  <button class="tab" role="tab" id="tab-ingest" aria-controls="view-ingest" aria-selected="false" tabindex="-1" data-view="ingest"><span class="tab__index">05</span>Ingest</button>
</nav>

<main id="main" class="main">
  <section class="view is-active" id="view-graph" role="tabpanel" aria-labelledby="tab-graph" tabindex="0">
    <div class="view__head">
      <div>
        <p class="eyebrow">01 / KNOWLEDGE GRAPH</p>
        <h2 class="view__title">Evidence, entities and beliefs.</h2>
        <p class="view__sub">Click any node to open its provenance: the full derivation chain back to signed evidence, bi-temporal validity, principal and builder attribution, signature state, and a preview of dependents before you retract. Scrub <span class="mono">AS OF DATE</span> to travel back through institutional history and see what the organization knew on any past day.</p>
      </div>
      <div class="toolbar">
        <label class="field">
          <span class="field__label">Focus entity / term</span>
          <input id="entity-search" class="input input--mono" placeholder="entity or search term" autocomplete="off" spellcheck="false" />
        </label>
        <div class="time-travel" id="graph-time-travel" role="group" aria-label="Graph as-of time travel">
          <span class="field__label">As of date</span>
          <div class="pill-row" role="group" aria-label="Graph as-of presets">
            <button class="pill is-active" type="button" data-asof-target="graph" data-asof="now" aria-pressed="true">NOW</button>
            <button class="pill" type="button" data-asof-target="graph" data-asof="-7d" aria-pressed="false">−7D</button>
            <button class="pill" type="button" data-asof-target="graph" data-asof="-30d" aria-pressed="false">−30D</button>
            <button class="pill" type="button" data-asof-target="graph" data-asof="-1y" aria-pressed="false">−1Y</button>
          </div>
          <div class="time-travel__row">
            <input id="graph-as-of" class="input input--mono input--date" type="date" aria-label="Show what the organization knew on this valid date" />
            <label class="toggle toggle--compact">
              <input id="graph-history" type="checkbox" />
              <span class="toggle__label">Include history</span>
            </label>
          </div>
          <p class="asof-badge" id="graph-asof-badge" data-state="live" role="status" aria-live="polite">LIVE · CURRENT KNOWLEDGE</p>
        </div>
        <label class="toggle">
          <input id="graph-communities" type="checkbox" />
          <span class="toggle__label">Group by community / cluster</span>
        </label>
        <button class="btn" type="button" id="graph-reload">Reload graph</button>
      </div>
    </div>
    <div class="legend" aria-label="Node legend">
      <span class="legend__item"><span class="legend__shape shape--evidence" aria-hidden="true"></span>Evidence</span>
      <span class="legend__item"><span class="legend__shape shape--entity" aria-hidden="true"></span>Entity</span>
      <span class="legend__item"><span class="legend__shape shape--belief" aria-hidden="true"></span>Belief</span>
      <span class="legend__item"><span class="badge" data-standing="accepted">Accepted</span></span>
      <span class="legend__item"><span class="badge" data-standing="corroborated">Corroborated</span></span>
      <span class="legend__item"><span class="badge" data-standing="proposed">Proposed</span></span>
      <span class="legend__item"><span class="badge" data-standing="contested">Contested</span></span>
      <span class="legend__item"><span class="badge" data-standing="superseded">Superseded</span></span>
      <span class="legend__item"><span class="badge" data-standing="retracted">Retracted</span></span>
    </div>
    <div class="stats-strip" id="graph-stats" aria-label="Graph counters"></div>
    <div class="asof-results" id="graph-asof-results" aria-live="polite" hidden></div>
    <div class="graph-shell">
      <div class="canvas-wrap">
        <canvas id="graph-canvas" role="img" aria-label="Force-directed knowledge graph of evidence, entities and beliefs"></canvas>
        <div class="graph-hint" id="graph-hint">LOADING GRAPH</div>
        <div class="graph-zoom">
          <button class="btn" type="button" id="zoom-out" aria-label="Zoom out">−</button>
          <button class="btn" type="button" id="zoom-reset" aria-label="Reset zoom">1:1</button>
          <button class="btn" type="button" id="zoom-in" aria-label="Zoom in">+</button>
        </div>
      </div>
      <aside class="inspector" aria-label="Provenance inspector">
        <div class="inspector__head">
          <h2 class="panel__title">Provenance inspector</h2>
          <span class="badge badge--type">WHY()</span>
        </div>
        <div class="cluster-panel" id="cluster-panel" hidden>
          <div class="cluster-panel__head">
            <h3 class="section-label">Clusters · community overview</h3>
            <span class="badge badge--type" id="cluster-mode-badge">LOCAL COMPONENTS</span>
          </div>
          <div class="cluster-list" id="cluster-summary"></div>
        </div>
        <div class="inspector__body" id="provenance-body"></div>
      </aside>
    </div>
  </section>

  <section class="view" id="view-curator" role="tabpanel" aria-labelledby="tab-curator" tabindex="0" hidden>
    <div class="view__head">
      <div>
        <p class="eyebrow">02 / HUMAN GOVERNANCE</p>
        <h2 class="view__title">Curator queue.</h2>
        <p class="view__sub">Off-agent approval surface for proposed, corroborated and contested beliefs. Conflicting claims sit side by side with their cited quotes, distinct principals and evidence roots. Approvals carry the exact payloadHash and are signed by your human or curator principal — never by an agent key.</p>
      </div>
      <div class="toolbar">
        <button class="btn" type="button" id="curator-refresh">Reload queue</button>
      </div>
    </div>
    <p class="eyebrow" id="curator-note"></p>
    <div id="curator-groups"></div>
  </section>

  <section class="view" id="view-recall" role="tabpanel" aria-labelledby="tab-recall" tabindex="0" hidden>
    <div class="view__head">
      <div>
        <p class="eyebrow">03 / RECALL &amp; 5-ARM TELEMETRY</p>
        <h2 class="view__title">Ask the graph.</h2>
        <p class="view__sub">Evidence-first retrieval with labelled beliefs, honest abstention, per-arm telemetry and the exact &lt;cortex_data_only&gt; envelope an agent receives. Pick an <span class="mono">AS OF DATE</span> to recall what the institution knew then — bi-temporal time travel, not a database snapshot.</p>
      </div>
    </div>
    <form class="panel" id="recall-form">
      <div class="panel__head">
        <h2 class="panel__title">Recall request</h2>
        <span class="badge badge--type">POST /v1/recall</span>
      </div>
      <div class="panel__body">
        <div class="toolbar">
          <label class="field" style="flex:1 1 280px">
            <span class="field__label">Query</span>
            <input id="recall-query" class="input" placeholder="what should the institution remember?" autocomplete="off" />
          </label>
          <label class="field">
            <span class="field__label">k</span>
            <input id="recall-k" class="input input--mono" type="number" min="1" max="50" value="8" />
          </label>
          <label class="field">
            <span class="field__label">Max tokens</span>
            <input id="recall-max-tokens" class="input input--mono" type="number" min="1" max="20000" value="2000" />
          </label>
          <div class="time-travel" id="recall-time-travel" role="group" aria-label="Recall as-of time travel">
            <span class="field__label">As of date</span>
            <div class="pill-row" role="group" aria-label="Recall as-of presets">
              <button class="pill is-active" type="button" data-asof-target="recall" data-asof="now" aria-pressed="true">NOW</button>
              <button class="pill" type="button" data-asof-target="recall" data-asof="-7d" aria-pressed="false">−7D</button>
              <button class="pill" type="button" data-asof-target="recall" data-asof="-30d" aria-pressed="false">−30D</button>
              <button class="pill" type="button" data-asof-target="recall" data-asof="-1y" aria-pressed="false">−1Y</button>
            </div>
            <div class="time-travel__row">
              <input id="recall-as-of" class="input input--mono input--date" type="date" aria-label="Recall beliefs valid on this date" />
              <label class="toggle toggle--compact">
                <input id="recall-history" type="checkbox" />
                <span class="toggle__label">Include history</span>
              </label>
            </div>
            <p class="asof-badge" id="recall-asof-badge" data-state="live" role="status" aria-live="polite">LIVE · CURRENT KNOWLEDGE</p>
          </div>
          <label class="field" style="flex-direction:row;align-items:center;gap:8px;padding-bottom:10px">
            <input id="recall-rerank" type="checkbox" />
            <span class="field__label" style="margin:0">Rerank</span>
          </label>
          <button class="btn btn--accent" type="submit" id="recall-submit">Run recall</button>
        </div>
      </div>
    </form>
    <div id="recall-results"></div>
  </section>

  <section class="view" id="view-audit" role="tabpanel" aria-labelledby="tab-audit" tabindex="0" hidden>
    <div class="view__head">
      <div>
        <p class="eyebrow">04 / CRYPTOGRAPHIC AUDIT</p>
        <h2 class="view__title">Verify the chain.</h2>
        <p class="view__sub">Offline audit of the signed hash chain plus live swarm state: work orders, watches, intents, handoffs and database counters. Verification never mutates the graph — copy the signed receipt as JSON for a 1-click proof attachment.</p>
      </div>
      <div class="toolbar">
        <button class="btn btn--accent" type="button" id="verify-btn">Verify audit chain</button>
        <button class="btn" type="button" id="audit-copy-proof">Copy audit proof JSON</button>
      </div>
    </div>
    <section class="panel" id="sync-panel" aria-labelledby="sync-panel-title">
      <div class="panel__head">
        <h2 class="panel__title" id="sync-panel-title">Replica sync · signed bundles</h2>
        <span class="badge badge--type">GET /v1/sync/export · POST /v1/sync/import</span>
      </div>
      <div class="panel__body sync-grid">
        <div class="sync-col">
          <h3 class="section-label">01 · Export preview</h3>
          <p class="small muted">Signed <span class="mono">SyncBundle</span> for the active scope. Record and tombstone counts are shown, never endpoint URLs or keys.</p>
          <div class="toolbar">
            <label class="field">
              <span class="field__label">Since seq</span>
              <input id="sync-since" class="input input--mono" type="number" min="0" step="1" value="0" />
            </label>
            <button class="btn" type="button" id="sync-export">Preview export bundle</button>
          </div>
          <div id="sync-export-result" class="sync-result"></div>
        </div>
        <div class="sync-col">
          <h3 class="section-label">02 · Import peer bundle</h3>
          <p class="small muted">Paste a <span class="mono">SyncBundle</span> from a peer replica. Tombstones win: deletions propagate before new records are accepted.</p>
          <label class="field">
            <span class="field__label">Peer bundle JSON</span>
            <textarea id="sync-bundle" class="input input--mono" rows="7" spellcheck="false" placeholder='{"scopeId":"scope:private","evidence":[],"beliefs":[],"tombstones":[]}'></textarea>
          </label>
          <div class="toolbar">
            <button class="btn btn--accent" type="button" id="sync-import">Import &amp; merge bundle</button>
          </div>
          <div id="sync-import-result" class="sync-result"></div>
        </div>
      </div>
    </section>
    <div id="audit-results"></div>
  </section>

  <section class="view" id="view-ingest" role="tabpanel" aria-labelledby="tab-ingest" tabindex="0" hidden>
    <div class="view__head">
      <div>
        <p class="eyebrow">05 / BULK INGEST</p>
        <h2 class="view__title">Bring the corpus in.</h2>
        <p class="view__sub">Upload up to 2,000 files per batch (20 MB each, 250 MB per job) or point the daemon at an allowlisted server directory. The browser batches large selections into 100-file chunks automatically. Files are parsed to clean Markdown, chunked when long, and written as signed evidence in atomic batches of 100 — watch progress live, then refresh the graph to compare it with your team graph.</p>
      </div>
      <div class="toolbar">
        <label class="toggle toggle--compact">
          <input id="ingest-chunk" type="checkbox" />
          <span class="toggle__label">Force chunking</span>
        </label>
        <button class="btn" type="button" id="ingest-refresh-graph">Refresh graph</button>
      </div>
    </div>

    <section class="panel" aria-labelledby="graph-build-title">
      <div class="panel__head">
        <h2 class="panel__title" id="graph-build-title">Build knowledge graph</h2>
        <span class="badge badge--type">POST /v1/graph/build</span>
      </div>
      <div class="panel__body">
        <p class="small muted">Promotes the zero-LLM Auto-KG entities and co-occurrence relations into the visible graph. Every completed ingest builds the default head automatically; raise the caps here to grow a fuller graph (idempotent, safe to repeat).</p>
        <div class="toolbar">
          <label class="field" style="flex:1 1 160px">
            <span class="field__label">Max entities</span>
            <input id="graph-build-max-entities" class="input input--mono" type="number" min="1" step="100" value="2000" inputmode="numeric" autocomplete="off" aria-label="Maximum entities to promote" />
          </label>
          <label class="field" style="flex:1 1 160px">
            <span class="field__label">Max relations</span>
            <input id="graph-build-max-relations" class="input input--mono" type="number" min="0" step="1000" value="20000" inputmode="numeric" autocomplete="off" aria-label="Maximum relations to promote" />
          </label>
          <button class="btn btn--accent" type="button" id="graph-build-start">BUILD KNOWLEDGE GRAPH</button>
        </div>
        <div id="graph-build-result" class="sync-result"></div>
      </div>
    </section>

    <div class="panel-grid">
      <section class="panel" aria-labelledby="ingest-upload-title">
        <div class="panel__head">
          <h2 class="panel__title" id="ingest-upload-title">Browser upload</h2>
          <span class="badge badge--type">POST /v1/ingest/batch</span>
        </div>
        <div class="panel__body">
          <div class="dropzone" id="ingest-drop" role="button" tabindex="0" aria-label="Drop documents or activate to choose files">
            <p class="dropzone__title">DROP DOCUMENTS HERE</p>
            <p class="small muted">HTML · Markdown · CSV/TSV · DOCX · PPTX · EPUB · PDF · JSON/YAML · TXT</p>
            <label class="btn btn--small" for="ingest-file-input">CHOOSE FILES / FOLDER</label>
            <input id="ingest-file-input" class="visually-hidden" type="file" multiple webkitdirectory aria-label="Choose documents to ingest" />
          </div>
          <p class="dropzone__summary" id="ingest-selection" role="status" aria-live="polite">NO FILES SELECTED</p>
          <div class="toolbar">
            <button class="btn btn--accent" type="button" id="ingest-start" disabled>Start upload</button>
          </div>
        </div>
      </section>

      <section class="panel" aria-labelledby="ingest-dir-title">
        <div class="panel__head">
          <h2 class="panel__title" id="ingest-dir-title">Server-side directory</h2>
          <span class="badge badge--type">POST /v1/ingest/dir</span>
        </div>
        <div class="panel__body">
          <label class="field">
            <span class="field__label">Allowlisted directory</span>
            <input id="ingest-dir-path" class="input input--mono" value="/data/imports" spellcheck="false" autocomplete="off" aria-label="Server directory to ingest" />
          </label>
          <p class="small muted">Allowed roots: <span class="mono">/data</span>, <span class="mono">/data/imports</span> and <span class="mono">CORTEX_INGEST_DIR</span>. Files are walked recursively (dotfiles skipped).</p>
          <div class="toolbar">
            <button class="btn btn--accent" type="button" id="ingest-dir-start">Ingest directory</button>
          </div>
        </div>
      </section>
    </div>

    <section class="panel" aria-labelledby="ingest-progress-title">
      <div class="panel__head">
        <h2 class="panel__title" id="ingest-progress-title">Job progress</h2>
        <span class="badge badge--type" id="ingest-job-badge">IDLE</span>
      </div>
      <div class="panel__body">
        <div class="progress" id="ingest-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" aria-label="Ingest progress">
          <span class="progress__bar" id="ingest-progress-bar"></span>
        </div>
        <p class="small muted" id="ingest-progress-label" role="status" aria-live="polite">NO JOB RUNNING</p>
        <div id="ingest-results"></div>
      </div>
    </section>

    <section class="panel" aria-labelledby="ingest-jobs-title">
      <div class="panel__head">
        <h2 class="panel__title" id="ingest-jobs-title">Recent jobs</h2>
        <span class="badge badge--type">GET /v1/ingest/jobs</span>
      </div>
      <div class="panel__body" id="ingest-jobs"></div>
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
    <p class="eyebrow" id="confirm-eyebrow">SIGNED ACTION</p>
    <h2 class="dialog__title" id="confirm-title">Confirm</h2>
    <div class="dialog__body" id="confirm-body"></div>
    <label class="field" id="confirm-reason-wrap" hidden>
      <span class="field__label">Reason (signed into the audit chain)</span>
      <textarea id="confirm-reason" class="input" rows="3" spellcheck="false"></textarea>
    </label>
    <div class="dialog__actions">
      <button class="btn" type="button" id="confirm-cancel">Cancel</button>
      <button class="btn btn--danger" type="button" id="confirm-accept">Confirm</button>
    </div>
  </form>
</dialog>

<script type="application/json" id="cortex-inspector-config">${config}</script>
<script nonce="${nonce}">${INSPECTOR_CLIENT_JS}</script>
</body>
</html>
`;
}
