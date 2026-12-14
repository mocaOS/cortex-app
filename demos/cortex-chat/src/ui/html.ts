/**
 * Cortex Chat document template.
 *
 * One self-contained HTML document: no build step, no client framework and no
 * CDN required for functionality. Fonts are progressive enhancement with
 * system fallbacks declared first in the CSS. All dynamic copy is escaped.
 */

import { randomBytes } from "node:crypto";

import { CLIENT_JS } from "./client.ts";
import { CORTEX_BANNER_WHITE_DATA_URI, CORTEX_FAVICON_DATA_URI } from "./logo.ts";
import { PRESETS, SUGGESTED_QUESTIONS } from "./presets.ts";
import { CHAT_CSS } from "./styles.ts";

export const CHAT_TITLE = "Cortex Chat — accountable institutional memory";
export const CHAT_VERSION = "2.0.0";

export interface ChatScopeView {
  id: string;
  name: string;
  kind: string;
  policy?: {
    minDistinctPrincipals: number;
    minDistinctEvidenceRoots: number;
    requireHumanApproval: boolean;
  };
  counts?: { evidence: number; beliefs: number; contested: number };
  policyHint?: string;
}

export interface RenderChatOptions {
  nonce?: string;
  version?: string;
  mode?: "zero-key-local" | "live-pi-sdk" | "remote";
  defaultScopeId?: string;
  scopes?: ChatScopeView[];
  /**
   * When true the selector offers `All scopes` (`*`) as its first option.
   * The summary counts come from `allScopes` when present.
   */
  allScopesSupported?: boolean;
  allScopes?: ChatScopeView;
  presets?: typeof PRESETS;
  suggestions?: typeof SUGGESTED_QUESTIONS;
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

/** Escape a JSON island so `</script>` can never terminate it early. */
export function serializeChatConfig(config: Record<string, unknown>): string {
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

export function createChatNonce(): string {
  return randomBytes(18).toString("base64url");
}

/** Content-Security-Policy for the demo document (inline style + nonce script). */
export function chatContentSecurityPolicy(nonce: string): string {
  return [
    "default-src 'self'",
    `script-src 'nonce-${nonce}'`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "connect-src 'self'",
    "img-src 'self' data:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

export function renderChatHtml(options: RenderChatOptions = {}): string {
  const nonce = options.nonce && /^[A-Za-z0-9_-]{8,}$/u.test(options.nonce)
    ? options.nonce
    : createChatNonce();
  const version = escapeHtml(options.version ?? CHAT_VERSION);
  const mode = options.mode ?? "zero-key-local";
  const defaultScopeId = options.defaultScopeId ?? "scope:acme-eng";
  const scopes = options.scopes ?? [
    { id: defaultScopeId, name: "Acme Engineering", kind: "team" },
  ];
  const allScopesSupported = Boolean(options.allScopesSupported);
  const config = serializeChatConfig({
    version: options.version ?? CHAT_VERSION,
    mode,
    defaultScopeId,
    scopes,
    ...(allScopesSupported
      ? {
          allScopesSupported: true,
          allScopes: options.allScopes ?? {
            id: "*",
            name: "All scopes",
            kind: "all",
          },
        }
      : {}),
    presets: options.presets ?? PRESETS,
    suggestions: options.suggestions ?? SUGGESTED_QUESTIONS,
  });
  const modeLabel =
    mode === "live-pi-sdk" ? "PI SDK LIVE" : mode === "remote" ? "REMOTE GRAPH" : "ZERO-KEY LOCAL";
  const scopeName = escapeHtml(scopes[0]?.name ?? "Acme Engineering");
  const scopeId = escapeHtml(defaultScopeId);

  return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<meta name="color-scheme" content="dark light" />
<meta name="description" content="Ask the institution. Every answer carries provenance: standing, contested alternatives, verbatim evidence and a why() derivation tree you can forget with one click." />
<title>${CHAT_TITLE}</title>
<link rel="icon" type="image/svg+xml" href="${CORTEX_FAVICON_DATA_URI}" />
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&amp;family=JetBrains+Mono:wght@400;500;600;700&amp;display=swap" rel="stylesheet" />
<style nonce="${nonce}">${CHAT_CSS}</style>
</head>
<body>
<a class="skip-link" href="#main">Skip to the conversation</a>
<div class="app" id="app">
  <header class="header" role="banner">
    <button class="icon-btn" id="menu-btn" type="button" aria-label="Open sidebar" aria-controls="sidebar" aria-expanded="false">
      <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16" stroke-linecap="round"/></svg>
    </button>
    <div class="brand">
      <img class="brand__logo" src="${CORTEX_BANNER_WHITE_DATA_URI}" alt="Cortex" />
      <div class="brand__sub">Institutional memory</div>
    </div>
    <!-- Legacy scope pill kept hidden (not removed) so the client binding stays
         total; the sidebar owns the scope switcher. -->
    <button class="pill pill--scope pill--button" id="header-scope" type="button" hidden aria-label="Active scope, open scope switcher" aria-controls="sidebar">
      <span class="pill__dot" aria-hidden="true"></span>
      <span data-scope-name>${scopeName}</span>
    </button>
    <div class="header__spacer"></div>
    <div class="header__cluster">
      <button class="icon-btn" id="new-chat-btn" type="button" aria-label="New chat" title="New chat">
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M12 5v14M5 12h14" stroke-linecap="round"/></svg>
      </button>
      <button class="icon-btn" id="evidence-open" type="button" aria-label="Open evidence drawer" title="Record evidence">
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M21 11.5 12.5 20a5 5 0 0 1-7-7L14 4.5a3.5 3.5 0 0 1 5 5L10.5 18a2 2 0 0 1-3-3l8-8" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </button>
      <button class="icon-btn" id="theme-toggle" type="button" aria-label="Toggle dark and light theme" title="Toggle theme">
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M12 3v2m0 14v2M3 12h2m14 0h2M5.6 5.6l1.4 1.4m10 10 1.4 1.4m0-12.8-1.4 1.4m-10 10L5.6 18.4"/><circle cx="12" cy="12" r="4"/></svg>
      </button>
    </div>
  </header>

  <aside class="sidebar" id="sidebar" data-open="false" aria-label="Sessions and scopes" aria-hidden="true">
    <div class="sidebar__head">
      <span class="eyebrow">Workspace</span>
      <button class="icon-btn sidebar__close" id="sidebar-close" type="button" aria-label="Close sidebar">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" stroke-linecap="round"/></svg>
      </button>
    </div>
    <div class="sidebar__body">
      <button class="btn btn--full" id="sidebar-new-chat" type="button">+ New chat</button>
      <label class="sr-only" for="session-search">Search sessions</label>
      <input class="search" id="session-search" type="search" placeholder="SEARCH SESSIONS" autocomplete="off" spellcheck="false" />
      <section class="sidebar__section" aria-labelledby="scopes-label">
        <div class="sidebar__label">
          <span class="eyebrow" id="scopes-label">Scopes</span>
          <span class="eyebrow" data-scope-count>2</span>
        </div>
        <div class="scope-list" id="scope-list" role="group" aria-labelledby="scopes-label"></div>
        <p class="hint" id="scope-hint" style="margin:6px 0 0"></p>
      </section>
      <section class="sidebar__section" aria-labelledby="sessions-label">
        <div class="sidebar__label">
          <span class="eyebrow" id="sessions-label">Sessions</span>
        </div>
        <div class="session-list" id="session-list"></div>
      </section>
      <section class="sidebar__section" aria-labelledby="tools-label">
        <div class="sidebar__label">
          <span class="eyebrow" id="tools-label">Workspace</span>
          <span class="eyebrow mono" data-scope-id>${scopeId}</span>
        </div>
        <div class="sidebar__tools">
          <button class="btn btn--full btn--small" id="graph-btn" type="button" aria-label="Open scope graph summary" aria-controls="graph-drawer" aria-expanded="false" title="Scope graph, communities and audit chain">
            <span class="dot" data-standing="accepted" aria-hidden="true"></span>
            <span>Graph &amp; communities</span>
          </button>
          <span class="sidebar__mode" id="header-mode" data-mode="${escapeHtml(mode)}" role="status" aria-live="polite">${modeLabel}</span>
        </div>
        <details class="sidebar__details">
          <summary class="eyebrow">Bi-temporal recall · AS OF date</summary>
          <label class="field"><span>As of date</span><input class="input" id="asof-input" type="date" /></label>
          <p class="hint">Only beliefs and evidence valid on this date are recalled. Now clears the pin.</p>
          <div class="sidebar__asof-actions">
            <button class="btn btn--small" id="asof-clear" type="button">Now</button>
            <button class="btn btn--accent btn--small" id="asof-apply" type="button">Apply</button>
          </div>
        </details>
      </section>
    </div>
    <div class="sidebar__foot">
      <button class="btn btn--full btn--small" id="reset-seed" type="button">Reset demo seed</button>
      <div class="hint">Sessions live in <span class="mono">localStorage</span>. The memory lives in Cortex — killing the tab loses only the chat list.</div>
    </div>
  </aside>
  <button class="backdrop" id="sidebar-backdrop" type="button" aria-label="Close sidebar" tabindex="-1" hidden></button>

  <main class="main" id="main" role="main" tabindex="-1">
    <section class="empty" id="empty" aria-labelledby="empty-title">
      <span class="empty__mark" aria-hidden="true"></span>
      <h1 class="empty__title" id="empty-title">Ask the institution.</h1>
      <p class="empty__desc" id="empty-desc">${escapeHtml(PRESETS[0]?.description ?? "")}</p>
      <div class="presets" id="presets" role="group" aria-label="Assistant presets"></div>
      <div class="suggestions" id="suggestions" role="group" aria-label="Suggested questions"></div>
    </section>
    <div class="thread" id="thread" aria-live="polite" aria-relevant="additions text"></div>
  </main>

  <div class="composer-wrap">
    <div class="composer">
      <div class="composer__modes" role="group" aria-label="Answer mode">
        <button class="mode-pill" id="mode-chat" type="button" data-mode="chat" aria-pressed="true">Chat</button>
        <button class="mode-pill" id="mode-deep" type="button" data-mode="deep" aria-pressed="false">Deep research</button>
      </div>
      <div class="composer__pin" id="asof-badge" hidden>
        <span>As of <span class="mono" id="asof-badge-value"></span></span>
        <button class="composer__pin-clear" id="asof-badge-clear" type="button" aria-label="Clear the as-of date" title="Clear the bi-temporal pin">×</button>
      </div>
      <form class="composer__bar" id="composer" autocomplete="off">
        <label class="sr-only" for="composer-input">Ask Cortex</label>
        <input class="composer__input" id="composer-input" type="text" placeholder="Ask about decisions, contracts, incidents…" maxlength="2000" />
        <button class="send" id="send-btn" type="submit" aria-label="Send message" disabled>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M12 19V5m0 0-6 6m6-6 6 6" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
        <button class="stop" id="stop-btn" type="button" aria-label="Stop streaming" hidden>Stop</button>
      </form>
    </div>
  </div>
</div>

<div class="modal" id="inspector" role="dialog" aria-modal="true" aria-labelledby="inspector-title" hidden>
  <div class="modal__panel" id="inspector-panel" tabindex="-1">
    <div class="modal__head">
      <div class="modal__glyph" id="inspector-glyph" aria-hidden="true">▤</div>
      <div class="modal__titles">
        <h2 class="modal__title" id="inspector-title">Source inspector</h2>
        <div class="modal__sub" id="inspector-sub"></div>
      </div>
      <button class="icon-btn" id="inspector-close" type="button" aria-label="Close source inspector">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" stroke-linecap="round"/></svg>
      </button>
    </div>
    <div class="modal__subbar" id="inspector-subbar" hidden>
      <span class="modal__subbar-count" id="inspector-passage"></span>
      <span class="badge badge--integrity" id="inspector-integrity"></span>
      <span class="modal__subbar-spacer"></span>
      <button class="btn btn--small" id="inspector-jump-btn" type="button" title="Scroll back to the cited passage" hidden>Jump to cited passage</button>
      <button class="btn btn--small" id="inspector-copy-btn" type="button" hidden>Copy quote</button>
      <button class="btn btn--small" id="inspector-link-btn" type="button" hidden>Open source</button>
    </div>
    <div class="modal__body" id="inspector-body"></div>
  </div>
</div>

<div class="drawer" id="drawer" data-open="false" aria-hidden="true" aria-label="Evidence drawer">
  <div class="drawer__head">
    <div>
      <div class="eyebrow">Evidence drawer</div>
      <div class="brand__title" style="font-size:14px">Record a source</div>
    </div>
    <button class="icon-btn" id="drawer-close" type="button" aria-label="Close evidence drawer">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" stroke-linecap="round"/></svg>
    </button>
  </div>
  <div class="drawer__body">
    <p class="hint">Paste text or drop a file. Recording signs the evidence with the demo human principal, stores it AES-256-GCM encrypted and makes it recallable immediately.</p>
    <form id="evidence-form" style="display:grid;gap:10px">
      <label class="field"><span>Title</span><input class="input" id="evidence-title" placeholder="e.g. Aurora renewal memo" maxlength="120" /></label>
      <label class="field"><span>Source URI</span><input class="input mono" id="evidence-uri" placeholder="https://wiki.acme.internal/…" /></label>
      <label class="field"><span>Image evidence · PNG / JPEG / WebP</span><input class="input" id="evidence-image" type="file" accept="image/png,image/jpeg,image/webp" /></label>
      <label class="field"><span>Image caption</span><input class="input" id="evidence-caption" placeholder="What does this image show?" maxlength="240" /></label>
      <div class="media-preview" id="evidence-image-preview" hidden></div>
      <label class="field"><span>Document text</span><textarea class="textarea" id="evidence-content" placeholder="Paste the evidence exactly as written. Quotes are verified verbatim against this text."></textarea></label>
      <div style="display:flex;gap:6px;justify-content:flex-end">
        <button class="btn btn--accent btn--small" id="record-btn" type="submit">Record evidence</button>
      </div>
    </form>
    <div id="drawer-results"></div>
    <form id="assert-form" style="display:grid;gap:10px;border-top:1px solid var(--border);padding-top:12px">
      <div class="eyebrow">Assert a quote-verified belief</div>
      <label class="field"><span>Claim key</span><input class="input mono" id="claim-key" placeholder="payments.vendor.claim" maxlength="120" /></label>
      <label class="field"><span>Belief content</span><textarea class="textarea" id="claim-content" style="min-height:70px" placeholder="One sentence the institution should be able to cite."></textarea></label>
      <label class="field"><span>Verbatim quote</span><input class="input mono" id="claim-quote" placeholder="Exact slice of the evidence text" /></label>
      <div style="display:flex;gap:6px;justify-content:flex-end">
        <button class="btn btn--small" id="assert-btn" type="submit" disabled>Assert belief</button>
      </div>
      <p class="hint" id="assert-hint">Record evidence first — the assert step reuses the new evidence id as its derivation parent.</p>
    </form>
  </div>
</div>
<button class="backdrop" id="drawer-backdrop" type="button" aria-label="Close evidence drawer" tabindex="-1" hidden></button>

<div class="drawer drawer--graph" id="graph-drawer" data-open="false" aria-hidden="true" aria-label="Scope graph summary">
  <div class="drawer__head">
    <div>
      <div class="eyebrow">Scope graph</div>
      <div class="brand__title" id="graph-title" style="font-size:14px">Graph &amp; communities</div>
    </div>
    <button class="icon-btn" id="graph-close" type="button" aria-label="Close graph summary">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" stroke-linecap="round"/></svg>
    </button>
  </div>
  <div class="drawer__body" id="graph-body">
    <p class="hint">Loading the live graph…</p>
  </div>
</div>
<button class="backdrop" id="graph-backdrop" type="button" aria-label="Close graph summary" tabindex="-1" hidden></button>

<div class="dialog" id="forget-dialog" role="dialog" aria-modal="true" aria-labelledby="forget-title" hidden>
  <div class="dialog__panel" role="document">
    <div class="eyebrow" style="color:var(--destructive)">Signed action · irreversible</div>
    <h2 class="dialog__title" id="forget-title">Forget &amp; crypto-shred?</h2>
    <div class="dialog__body" id="forget-body"></div>
    <div id="forget-receipt"></div>
    <div class="dialog__actions">
      <button class="btn btn--small" id="forget-cancel" type="button">Cancel</button>
      <button class="btn btn--danger btn--small" id="forget-confirm" type="button">Forget &amp; crypto-shred</button>
    </div>
  </div>
</div>

<div class="toast" id="toast" role="status" aria-live="polite"></div>

<script type="application/json" id="cortex-chat-config">${config}</script>
<script nonce="${nonce}">${CLIENT_JS}</script>
</body>
</html>
`;
}
