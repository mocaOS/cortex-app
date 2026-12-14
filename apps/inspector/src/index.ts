/**
 * `@mocaos/cortex-inspector` public surface.
 *
 * `renderInspectorHtml()` produces one self-contained document and
 * `createInspectorHandler()` returns a Web Request/Response handler so a
 * Cortex daemon can mount the surface at `GET /ui` without a build step.
 * The same document works standalone against any Cortex v2 HTTP daemon.
 */

import {
  inspectorContentSecurityPolicy,
  renderInspectorHtml,
  resolveInspectorOptions,
  type InspectorOptions,
} from "./html.ts";

export {
  INSPECTOR_TITLE,
  INSPECTOR_VERSION,
  createInspectorNonce,
  escapeHtml,
  inspectorContentSecurityPolicy,
  normalizeApiBase,
  renderInspectorHtml,
  resolveInspectorOptions,
  serializeInspectorConfig,
} from "./html.ts";
export type { InspectorCspOptions, InspectorOptions } from "./html.ts";
export { INSPECTOR_CLIENT_JS } from "./client/index.ts";
export { CORTEX_FAVICON_DATA_URI, CORTEX_MARK_MASK_DATA_URI } from "./favicon.ts";
export {
  SIGN_IN_CSS,
  SIGN_IN_JS,
  SIGN_IN_TITLE,
  renderSignInHtml,
  signInHtmlResponse,
} from "./login.ts";
export type { SignInOptions } from "./login.ts";

export type InspectorHandlerOptions = InspectorOptions;

const UI_PATHS = new Set(["/", "/ui", "/ui/", "/ui/index.html"]);

function securityHeaders(options: InspectorOptions, nonce: string): Record<string, string> {
  return {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": inspectorContentSecurityPolicy({
      apiBase: options.apiBase,
      nonce,
    }),
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "cross-origin-opener-policy": "same-origin",
    "permissions-policy": "camera=(), microphone=(), geolocation=()",
    "cache-control": "no-store",
  };
}

/** Build the complete HTTP response for the inspector surface. */
export function inspectorHtmlResponse(options: InspectorOptions = {}): Response {
  const resolved = resolveInspectorOptions(options);
  const html = renderInspectorHtml({ ...options, nonce: resolved.nonce });
  return new Response(html, {
    status: 200,
    headers: securityHeaders(options, resolved.nonce),
  });
}

/**
 * Web Request/Response handler for the inspector UI.
 *
 * Serves `GET|HEAD /ui` (and `/`, `/ui/`, `/ui/index.html`). Every other
 * method/path gets a precise 405/404 so a daemon can compose it safely.
 */
export function createInspectorHandler(
  options: InspectorOptions = {},
): (request: Request) => Promise<Response> {
  return async function inspectorHandler(request: Request): Promise<Response> {
    const method = request.method.toUpperCase();
    const path = new URL(request.url).pathname;

    if (method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          allow: "GET, HEAD, OPTIONS",
          "access-control-allow-methods": "GET, HEAD, OPTIONS",
          "access-control-allow-headers": "content-type, x-api-key, authorization, x-curator-token",
        },
      });
    }

    if (!UI_PATHS.has(path)) {
      return new Response("not found", {
        status: 404,
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
        },
      });
    }

    if (method !== "GET" && method !== "HEAD") {
      return new Response("method not allowed", {
        status: 405,
        headers: {
          "content-type": "text/plain; charset=utf-8",
          allow: "GET, HEAD, OPTIONS",
          "x-content-type-options": "nosniff",
        },
      });
    }

    const resolved = resolveInspectorOptions(options);
    const html = renderInspectorHtml({ ...options, nonce: resolved.nonce });
    return new Response(method === "HEAD" ? null : html, {
      status: 200,
      headers: securityHeaders(options, resolved.nonce),
    });
  };
}
