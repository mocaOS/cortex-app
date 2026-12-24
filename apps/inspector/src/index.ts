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
export type {
  InspectorCspOptions,
  InspectorOptions,
  ResolvedInspectorOptions,
} from "./html.ts";
export { INSPECTOR_CLIENT_JS } from "./client/index.ts";
export {
  WORKSHOP_UI_CSS,
  WORKSHOP_UI_FALLBACK,
  WORKSHOP_UI_KEYS,
  WORKSHOP_UI_LOCALES,
  buildWorkshopProjectionRows,
  normalizeWorkshopUiLocale,
  renderWorkshopUiShell,
  resolveWorkshopUiStrings,
  translateWorkshopUiKey,
  translateWorkshopUiText,
  workshopUiConfig,
} from "./p53-ui.ts";
export type {
  WorkshopProjection,
  WorkshopProjectionRow,
  WorkshopUiLocale,
  WorkshopUiTranslations,
} from "./p53-ui.ts";
export {
  DE_CATALOG,
  EN_CATALOG,
  LOCALE_CATALOGS,
  SUPPORTED_LOCALES,
  W53_DOM_ARIA_KEYS,
  W53_DOM_IDS,
  WORKSHOP_FROZEN_CATALOGS,
  WORKSHOP_FROZEN_DE,
  WORKSHOP_FROZEN_EN,
  WORKSHOP_FROZEN_KEYS,
  ariaLabelForDomId,
  createTranslator,
  describeImpactConfirmation,
  describeResolution,
  formatConclusion,
  formatMessage,
  formatQuote,
  getCatalog,
  localizedDomLabels,
  resolveLocale,
} from "./p53-locales.ts";
export type {
  Catalog,
  ImpactActionKind,
  ImpactConfirmation,
  Locale,
  MessageKey,
  MessageParams,
  ResolutionForDisplay,
  Translator,
  W53DomId,
  WorkshopFrozenCatalog,
  WorkshopFrozenKey,
} from "./p53-locales.ts";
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

    const queryLocale = new URL(request.url).searchParams.get("locale") ?? new URL(request.url).searchParams.get("lang");
    const effectiveOptions: InspectorOptions = queryLocale
      ? { ...options, locale: queryLocale }
      : options;
    const resolved = resolveInspectorOptions(effectiveOptions);
    const html = renderInspectorHtml({ ...effectiveOptions, nonce: resolved.nonce });
    return new Response(method === "HEAD" ? null : html, {
      status: 200,
      headers: securityHeaders(options, resolved.nonce),
    });
  };
}
