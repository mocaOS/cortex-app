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
import {
  createMountedAccessibleReviewRouter,
  type MountedReviewActionInput,
  type MountedReviewSnapshot,
} from "./p75-mounted-review.ts";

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
export {
  P71_DE_MESSAGES,
  P71_EN_MESSAGES,
  P71_LOCALES,
  P71_MESSAGES,
  escapeP71Html,
  normalizeP71Locale,
  p71Message,
  renderDeletionScopeNotice,
  renderModelConsentPanel,
  renderSubjectKnowledgeView,
} from "./p71-accessible-review.ts";
export type {
  P71DeletionScopeNoticeInput,
  P71Locale,
  P71MessageKey,
  P71MessageParams,
  P71ModelConsentPanelInput,
  P71SubjectKnowledgeItem,
  P71SubjectKnowledgeViewInput,
  P71TechnicalFields,
  P71TechnicalValue,
} from "./p71-accessible-review.ts";
export { CORTEX_FAVICON_DATA_URI, CORTEX_MARK_MASK_DATA_URI } from "./favicon.ts";
export {
  SIGN_IN_CSS,
  SIGN_IN_JS,
  SIGN_IN_TITLE,
  renderSignInHtml,
  signInHtmlResponse,
} from "./login.ts";
export type { SignInOptions } from "./login.ts";
export * from "./p75-mounted-review.ts";

export interface InspectorReviewOptions {
  /** Consent scope id shown in the mounted review routes. */
  scopeId?: string;
  /** Human-readable subject label shown in the subject-knowledge view. */
  subjectLabel?: string;
  /** Initial capture consent flag. */
  captureConsent?: boolean;
  /** Initial model-egress consent flag. */
  modelEgressConsent?: boolean;
  /** Optional live snapshot bound to mounted review responses. */
  snapshot?: MountedReviewSnapshot;
}

export interface InspectorHandlerOptions extends InspectorOptions {
  /** Shared router so mounted consent mutations persist across requests. */
  reviewRouter?: ReturnType<typeof createMountedAccessibleReviewRouter>;
  /** Initial state for the per-handler mounted review router. */
  review?: InspectorReviewOptions;
}

const UI_PATHS = new Set(["/", "/ui", "/ui/", "/ui/index.html"]);
const MOUNTED_REVIEW_PATHS = new Set([
  "/ui/review",
  "/ui/consent",
  "/ui/deletion-notice",
  "/ui/review/refresh-preview",
  "/ui/review/refresh_preview",
  "/ui/review/open_evidence",
  "/ui/review/open-evidence",
  "/ui/review/evidence",
  "/ui/review/refresh",
  "/ui/review/approve",
  "/ui/review/reject",
  "/ui/review/correct",
]);

/**
 * Parse one boolean form field. JSON requests require a strict boolean; only
 * `application/x-www-form-urlencoded` admits the HTML form string spellings.
 */
function parseBooleanField(
  value: unknown,
  allowFormStrings: boolean,
): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (allowFormStrings && typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true" || normalized === "1" || normalized === "on") return true;
    if (normalized === "false" || normalized === "0" || normalized === "off") return false;
  }
  return undefined;
}

async function readMountedReviewBody(
  request: Request,
): Promise<NonNullable<MountedReviewActionInput["body"]>> {
  const raw = await request.text();
  if (raw.trim().length === 0) return {};
  const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
  const isJson = contentType.includes("application/json");
  const isForm = contentType.includes("application/x-www-form-urlencoded");
  let source: Record<string, unknown> = {};
  if (isJson) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        source = parsed as Record<string, unknown>;
      }
    } catch {
      source = {};
    }
  } else {
    try {
      const params = new URLSearchParams(raw);
      for (const [key, value] of params.entries()) source[key] = value;
    } catch {
      source = {};
    }
  }
  const hasOwn = (key: string): boolean =>
    Object.prototype.hasOwnProperty.call(source, key);

  const rawConsent =
    typeof source["consent"] === "string"
      ? source["consent"].trim().toLowerCase()
      : undefined;
  let action: unknown =
    typeof source["action"] === "string" ? source["action"] : undefined;
  let hasCapture = false;
  let rawCapture: unknown;
  let hasEgress = false;
  let rawEgress: unknown;

  const parseField = (value: unknown): unknown => {
    const parsed = parseBooleanField(value, isForm);
    return parsed !== undefined ? parsed : value;
  };

  if (rawConsent !== undefined) {
    if (rawConsent === "grant") {
      action = "grant";
      hasCapture = true;
      rawCapture = true;
      hasEgress = true;
      rawEgress = true;
    } else if (
      rawConsent === "keep_local" ||
      rawConsent === "local" ||
      rawConsent === "refuse"
    ) {
      action = "refuse";
    } else if (rawConsent === "withdraw" || rawConsent === "revoke") {
      action = "revoke";
      hasCapture = true;
      rawCapture = false;
      hasEgress = true;
      rawEgress = false;
    } else {
      action = rawConsent;
    }
  } else {
    if (hasOwn("captureConsent")) {
      hasCapture = true;
      rawCapture = isJson
        ? source["captureConsent"]
        : isForm
          ? parseField(source["captureConsent"])
          : source["captureConsent"];
    }
    if (hasOwn("modelEgressConsent")) {
      hasEgress = true;
      rawEgress = isJson
        ? source["modelEgressConsent"]
        : isForm
          ? parseField(source["modelEgressConsent"])
          : source["modelEgressConsent"];
    }
  }

  const stringFields = ["selectedId", "selectedItemId", "selected", "evidenceId", "itemId", "id", "content", "text", "newText", "reason", "revision", "expectedRevision", "slug", "sectionKey"] as const;
  const extra: Record<string, string> = {};
  for (const key of stringFields) {
    if (typeof source[key] === "string") extra[key] = source[key] as string;
  }
  return {
    ...(hasOwn("scopeId") ? { scopeId: source["scopeId"] as string } : {}),
    ...(action !== undefined
      ? {
          action: action as NonNullable<
            MountedReviewActionInput["body"]
          >["action"],
        }
      : {}),
    ...(typeof source["previewDigest"] === "string"
      ? { previewDigest: source["previewDigest"] }
      : {}),
    ...(hasCapture ? { captureConsent: rawCapture as boolean } : {}),
    ...(hasEgress ? { modelEgressConsent: rawEgress as boolean } : {}),
    ...extra,
  };
}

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
  options: InspectorHandlerOptions = {},
): (request: Request) => Promise<Response> {
  const scopeId =
    options.review?.scopeId ??
    (options.defaultScope && options.defaultScope !== "*"
      ? options.defaultScope
      : "scope:private");
  const subjectLabel =
    options.review?.subjectLabel ?? (options.actorId || "You");
  const reviewRouter =
    options.reviewRouter ??
    createMountedAccessibleReviewRouter({
      scopeId,
      subjectLabel,
      captureConsent: options.review?.captureConsent === true,
      modelEgressConsent: options.review?.modelEgressConsent === true,
      ...(options.review?.snapshot !== undefined ? { snapshot: options.review.snapshot } : {}),
    });

  return async function inspectorHandler(request: Request): Promise<Response> {
    const method = request.method.toUpperCase();
    const url = new URL(request.url);
    const path = url.pathname;
    const normalizedPath =
      path.length > 1 ? path.replace(/\/+$/u, "") : path;
    const mountedPath =
      MOUNTED_REVIEW_PATHS.has(normalizedPath) ||
      normalizedPath.startsWith("/ui/review/evidence/")
        ? normalizedPath
        : undefined;

    if (method === "OPTIONS") {
      const allowMountedPost =
        mountedPath === "/ui/consent" ||
        mountedPath === "/ui/review/approve" ||
        mountedPath === "/ui/review/reject" ||
        mountedPath === "/ui/review/correct" ||
        mountedPath === "/ui/review/refresh";
      const allow = allowMountedPost
        ? "GET, POST, HEAD, OPTIONS"
        : "GET, HEAD, OPTIONS";
      return new Response(null, {
        status: 204,
        headers: {
          allow,
          "access-control-allow-methods": allow,
          "access-control-allow-headers": "content-type, x-api-key, authorization, x-curator-token",
        },
      });
    }

    if (mountedPath !== undefined) {
      const locale =
        url.searchParams.get("locale") ??
        url.searchParams.get("lang") ??
        (typeof options.locale === "string" ? options.locale : undefined);
      const body =
        method === "POST" ? await readMountedReviewBody(request) : null;
      const query: Record<string, string | undefined> = {};
      for (const [key, value] of url.searchParams.entries()) query[key] = value;
      const view =
        url.searchParams.get("view") ?? url.searchParams.get("mode") ?? undefined;
      const selected =
        url.searchParams.get("selected") ??
        url.searchParams.get("selectedId") ??
        url.searchParams.get("evidenceId") ??
        url.searchParams.get("itemId") ??
        undefined;
      const rawFormat = url.searchParams.get("format");
      const format = rawFormat === "json" || rawFormat === "html" ? rawFormat : undefined;
      const accept = request.headers.get("accept") ?? undefined;
      const resolved = resolveInspectorOptions({
        ...options,
        ...(locale !== undefined ? { locale } : {}),
      });
      const result = reviewRouter.handle({
        path: mountedPath as MountedReviewActionInput["path"],
        method: method === "HEAD" ? "GET" : (method as "GET" | "POST"),
        nonce: resolved.nonce,
        ...(locale !== undefined ? { locale } : {}),
        ...(view !== undefined ? { view } : {}),
        ...(selected !== undefined
          ? { selectedId: selected, selected, evidenceId: selected }
          : {}),
        ...(format !== undefined ? { format } : {}),
        ...(accept !== undefined ? { accept } : {}),
        query,
        ...(body !== null ? { body } : {}),
      });
      const headers = securityHeaders(options, resolved.nonce);
      headers["content-type"] = result.contentType;
      if (result.errorCode !== undefined) {
        headers["x-cortex-error-code"] = result.errorCode;
      }
      return new Response(method === "HEAD" ? null : result.body, {
        status: result.status,
        headers,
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
