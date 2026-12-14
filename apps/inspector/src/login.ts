/**
 * Cortex Inspector — Sign-In document.
 *
 * A daemon that enforces auth serves this page at `/ui` until the browser has
 * a valid `cortex_ui_session` cookie (or presents an `X-API-Key` /
 * `Authorization: Bearer` credential). It is deliberately NOT the workspace:
 * no navigation, no views, no client runtime — only the banner, one password
 * field and the submit button, over the same monochrome shell (`#0a0a0a` ink,
 * `#e88e38` primary / `#fac56d` secondary brand accents, sharp edges).
 *
 * One nonce-guarded inline script upgrades the plain form into a JSON `fetch`
 * POST so a wrong key shows inline instead of re-rendering the page; without
 * JavaScript the form falls back to the exact same server route
 * (`POST /ui/login`, `application/x-www-form-urlencoded`).
 */

import {
  createInspectorNonce,
  escapeHtml,
  inspectorContentSecurityPolicy,
  normalizeApiBase,
} from "./html.ts";
import { CORTEX_FAVICON_DATA_URI } from "./favicon.ts";
import { CORTEX_BANNER_WHITE_DATA_URI } from "./logo.ts";

export const SIGN_IN_TITLE = "Cortex Inspector — Sign in";

export interface SignInOptions {
  /** Message rendered inline above the submit button. */
  error?: string;
  /** CSP nonce for the inline style/script. Generated when omitted. */
  nonce?: string;
  /** Absolute or root-relative daemon base. Defaults to same origin. */
  apiBase?: string;
  /** Document title override (always carries "Cortex Inspector"). */
  title?: string;
}

export const SIGN_IN_CSS = `
:root {
  color-scheme: dark;
  --ink: #0a0a0a;
  --surface: #0a0a0a;
  --surface-2: #121212;
  --line: #262626;
  --line-strong: #3a3a3a;
  --text: #f5f5f5;
  --text-dim: #a3a3a3;
  --accent: #e88e38;
  --accent-secondary: #fac56d;
  --danger: #ff5c5c;
  --sans: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  --mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
}
* { box-sizing: border-box; }
html, body { height: 100%; }
body {
  margin: 0;
  background: var(--surface);
  color: var(--text);
  font-family: var(--sans);
  font-size: 14px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
  display: grid;
  place-items: center;
  padding: 24px;
}
.signin {
  width: 100%;
  max-width: 340px;
  display: flex;
  flex-direction: column;
  gap: 18px;
  border: 1px solid var(--line);
  border-radius: 0;
  background: var(--surface);
  padding: 32px 28px;
}
.signin__logo {
  display: block;
  width: 132px;
  height: auto;
  image-rendering: auto;
}
.signin__title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  letter-spacing: -0.01em;
}
.signin__sub {
  margin: 0;
  color: var(--text-dim);
  font-size: 13px;
}
.signin__form {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin: 0;
}
.signin__label {
  font-family: var(--mono);
  font-size: 11px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--text-dim);
}
.signin__input {
  width: 100%;
  padding: 10px 12px;
  border: 1px solid var(--line-strong);
  border-radius: 0;
  background: var(--surface-2);
  color: var(--text);
  font-family: var(--mono);
  font-size: 13px;
}
.signin__input:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
  border-color: var(--accent);
}
.signin__error {
  margin: 0;
  color: var(--danger);
  font-size: 12px;
}
.signin__error[hidden] { display: none; }
.signin__button {
  width: 100%;
  padding: 10px 12px;
  border: 1px solid var(--accent);
  border-radius: 0;
  background: var(--accent);
  color: #0a0a0a;
  font-family: var(--sans);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
}
.signin__button:hover:not(:disabled) { background: var(--accent-secondary); border-color: var(--accent-secondary); }
.signin__button:disabled { opacity: 0.55; cursor: progress; }
.signin__foot {
  margin: 0;
  color: var(--text-dim);
  font-family: var(--mono);
  font-size: 11px;
}
`;

export const SIGN_IN_JS = `
(function () {
  'use strict';
  var form = document.getElementById('signin-form');
  var input = document.getElementById('signin-password');
  var button = document.getElementById('signin-submit');
  var errorBox = document.getElementById('signin-error');

  function showError(message) {
    if (!errorBox) return;
    errorBox.textContent = String(message || 'Invalid API key or password.');
    errorBox.hidden = false;
    if (errorBox.removeAttribute) errorBox.removeAttribute('hidden');
  }

  /**
   * A key saved by an older Inspector (or by a previous session) must never
   * shadow the fresh HttpOnly session cookie: the client would send it as
   * X-API-Key and a revoked key would break /health. Drop it before reloading.
   */
  function clearStaleKeys() {
    try {
      if (window.localStorage) window.localStorage.removeItem('cortex.apiKey');
    } catch (err) {}
    try {
      if (window.sessionStorage) window.sessionStorage.removeItem('cortex.apiKey');
    } catch (err) {}
  }

  if (input && input.focus) input.focus();
  if (!form || !form.addEventListener || !window.fetch) return;

  form.addEventListener('submit', function (event) {
    if (event && event.preventDefault) event.preventDefault();
    var secret = input && input.value ? String(input.value).trim() : '';
    if (!secret) {
      showError('Enter your API key or password.');
      return;
    }
    if (button) button.disabled = true;
    fetch('/ui/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ password: secret }),
      credentials: 'same-origin'
    }).then(function (response) {
      return response.text().then(function (text) {
        var data = null;
        try { data = text ? JSON.parse(text) : null; } catch (err) { data = null; }
        return { ok: response.ok, status: response.status, data: data };
      });
    }).then(function (result) {
      if (result && result.ok) {
        clearStaleKeys();
        window.location.reload();
        return;
      }
      if (button) button.disabled = false;
      if (result && result.status === 429) {
        showError('Too many attempts — wait a few minutes and try again.');
        return;
      }
      var message = result && result.data && (result.data.error || result.data.message);
      showError(message || 'Invalid API key or password.');
    }).catch(function () {
      if (button) button.disabled = false;
      if (form.submit) form.submit();
    });
  });
})();
`;

const HARDENED_HEADERS: Record<string, string> = {
  "content-type": "text/html; charset=utf-8",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cross-origin-opener-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
  "cache-control": "no-store",
};

/** Resolve the nonce exactly the way the workspace document does. */
function resolveSignInNonce(nonce: string | undefined): string {
  return /^[A-Za-z0-9_-]{8,}$/u.test(nonce ?? "") ? (nonce as string) : createInspectorNonce();
}

/** Render the standalone Sign-In document (no workspace DOM, no client bundle). */
export function renderSignInHtml(options: SignInOptions = {}): string {
  const nonce = resolveSignInNonce(options.nonce);
  const apiBase = normalizeApiBase(options.apiBase);
  const title = escapeHtml(options.title?.trim() || SIGN_IN_TITLE);
  const message = String(options.error ?? "").trim();
  const errorText = escapeHtml(message);
  const errorAttr = message.length > 0 ? "" : " hidden";

  return `<!doctype html>
<html lang="en" data-surface="cortex-signin">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="color-scheme" content="dark" />
<meta name="robots" content="noindex, nofollow" />
<meta name="description" content="Sign in to the Cortex Inspector." />
<title>${title}</title>
<link rel="icon" type="image/svg+xml" href="${CORTEX_FAVICON_DATA_URI}" />
<style nonce="${escapeHtml(nonce)}">${SIGN_IN_CSS}</style>
</head>
<body>
<main class="signin">
  <img class="signin__logo" src="${CORTEX_BANNER_WHITE_DATA_URI}" alt="Cortex" />
  <div>
    <h1 class="signin__title">Cortex Inspector</h1>
    <p class="signin__sub">Sign in to open the inspector.</p>
  </div>
  <form class="signin__form" id="signin-form" method="post" action="${escapeHtml(`${apiBase}/ui/login`)}">
    <label class="signin__label" for="signin-password">API key or password</label>
    <input type="password" name="password" placeholder="API key or password" autocomplete="current-password" id="signin-password" class="signin__input" spellcheck="false" required />
    <p class="signin__error" id="signin-error" role="alert"${errorAttr}>${errorText}</p>
    <button class="signin__button" id="signin-submit" type="submit">Sign in</button>
  </form>
  <p class="signin__foot">Cortex · local daemon</p>
</main>
<script nonce="${escapeHtml(nonce)}">${SIGN_IN_JS}</script>
</body>
</html>
`;
}

/** Complete HTTP response for the Sign-In document. */
export function signInHtmlResponse(options: SignInOptions = {}, status = 200): Response {
  const nonce = resolveSignInNonce(options.nonce);
  const html = renderSignInHtml({ ...options, nonce });
  return new Response(html, {
    status,
    headers: {
      ...HARDENED_HEADERS,
      "content-security-policy": inspectorContentSecurityPolicy({
        ...(options.apiBase ? { apiBase: options.apiBase } : {}),
        nonce,
      }),
    },
  });
}
