/**
 * Mounted EN/DE subject review, model consent and deletion-scope routes for
 * the Inspector.
 *
 * The router is a pure in-memory request handler. Every response embeds the
 * current preview digest and reuses the real accessible EN/DE fragments from
 * `p71-accessible-review.ts` (`renderSubjectKnowledgeView`,
 * `renderModelConsentPanel`, `renderDeletionScopeNotice`).
 *
 * Consent mutations are guarded by an explicit preview digest:
 *  - `preview` returns the current state without writing;
 *  - `refuse` returns the current state with guaranteed zero state change;
 *  - `grant` / `revoke` require the matching preview digest, otherwise they
 *    fail closed with HTTP 409 and `stale_preview_digest`.
 *
 * No environment variables, storage, network or timers are used for state.
 */

import { createHash } from "node:crypto";

import {
  escapeP71Html,
  normalizeP71Locale,
  renderDeletionScopeNotice,
  renderModelConsentPanel,
  renderSubjectKnowledgeView,
} from "./p71-accessible-review.ts";

export const P75_MOUNTED_REVIEW_SCHEMA = "cortex/p75-mounted-review@1" as const;

export type MountedReviewPath = "/ui/review" | "/ui/consent" | "/ui/deletion-notice";

export interface MountedConsentState {
  scopeId: string;
  locale: "en" | "de";
  captureConsent: boolean;
  modelEgressConsent: boolean;
  previewDigest: string;
  updatedAt: string;
}

export interface MountedReviewActionInput {
  path: MountedReviewPath;
  method: "GET" | "POST";
  locale?: string;
  body?: {
    scopeId?: string;
    action?: "grant" | "revoke" | "refuse" | "preview";
    previewDigest?: string;
    captureConsent?: boolean;
    modelEgressConsent?: boolean;
  } | null;
}

export interface MountedReviewHttpResult {
  status: number;
  contentType: string;
  body: string;
  mutated: boolean;
  state: MountedConsentState;
  errorCode?: "stale_preview_digest" | "method_not_allowed" | "unknown_route" | "invalid_action";
}

type P75Locale = "en" | "de";
type P75ErrorCode = NonNullable<MountedReviewHttpResult["errorCode"]>;
type P75ConsentStatus = "pending" | "granted" | "local_only" | "withdrawn";

const P75_CONTENT_TYPE = "text/html; charset=utf-8";

const P75_EN = {
  navLabel: "Review and consent",
  navReview: "What is known",
  navConsent: "Model consent",
  navDeletion: "Deletion scope",
  previewDigestLabel: "Preview digest",
  controlsLegend: "Consent actions",
  controlsHint:
    "Preview first, then Grant or Revoke with that preview. Refuse changes nothing.",
  actionPreview: "Preview",
  actionGrant: "Grant",
  actionRevoke: "Revoke",
  actionRefuse: "Refuse",
  captureLabel: "Capture from tools",
  captureOn: "Capture is allowed",
  captureOff: "Capture is not allowed",
  egressLabel: "External model processing",
  egressOn: "External model processing is allowed",
  egressOff: "External model processing is not allowed",
  modelName: "Optional model",
  storage: "On this device only",
  cost: "Free",
  undo: "Choose Withdraw or Keep local",
  errorStale: "The preview is out of date. Nothing was changed; preview again and retry.",
  errorInvalidAction: "Unknown consent action. Nothing was changed.",
  errorUnknownRoute: "Unknown review route.",
  errorMethod: "Method not allowed for this route.",
} as const;

const P75_DE: Record<keyof typeof P75_EN, string> = {
  navLabel: "Übersicht und Zustimmung",
  navReview: "Was bekannt ist",
  navConsent: "Zustimmung für Modelle",
  navDeletion: "Löschumfang",
  previewDigestLabel: "Vorschau-Prüfsumme",
  controlsLegend: "Zustimmungsaktionen",
  controlsHint:
    "Zuerst die Vorschau, dann mit dieser Vorschau erlauben oder widerrufen. Ablehnen ändert nichts.",
  actionPreview: "Vorschau",
  actionGrant: "Erlauben",
  actionRevoke: "Widerrufen",
  actionRefuse: "Ablehnen",
  captureLabel: "Erfassung aus Werkzeugen",
  captureOn: "Erfassung ist erlaubt",
  captureOff: "Erfassung ist nicht erlaubt",
  egressLabel: "Externe Modellverarbeitung",
  egressOn: "Externe Modellverarbeitung ist erlaubt",
  egressOff: "Externe Modellverarbeitung ist nicht erlaubt",
  modelName: "Optionales Modell",
  storage: "Nur auf diesem Gerät",
  cost: "Kostenlos",
  undo: "Widerrufen oder Nur lokal wählen",
  errorStale: "Die Vorschau ist veraltet. Nichts wurde geändert; bitte neu ansehen und erneut versuchen.",
  errorInvalidAction: "Unbekannte Zustimmungsaktion. Nichts wurde geändert.",
  errorUnknownRoute: "Unbekannte Übersichtsroute.",
  errorMethod: "Methode für diese Route nicht erlaubt.",
};

function p75Text(locale: P75Locale, key: keyof typeof P75_EN): string {
  return locale === "de" ? P75_DE[key] : P75_EN[key];
}

/** Deterministic SHA-256 hex digest over canonical consent preview fields. */
export function computeConsentPreviewDigest(
  state: Pick<MountedConsentState, "scopeId" | "captureConsent" | "modelEgressConsent">,
): string {
  const canonical = {
    scopeId: String(state.scopeId),
    captureConsent: Boolean(state.captureConsent),
    modelEgressConsent: Boolean(state.modelEgressConsent),
  };
  return createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex");
}

function nextIsoTimestamp(previous: string): string {
  const previousMs = Date.parse(previous);
  const now = Date.now();
  const nextMs =
    Number.isFinite(previousMs) && now <= previousMs ? previousMs + 1 : now;
  return new Date(nextMs).toISOString();
}

function initialConsentStatus(
  captureConsent: boolean,
  modelEgressConsent: boolean,
): P75ConsentStatus {
  if (modelEgressConsent) return "granted";
  if (!captureConsent && !modelEgressConsent) return "pending";
  return "local_only";
}

export function createMountedAccessibleReviewRouter(initial: {
  scopeId: string;
  subjectLabel: string;
  captureConsent?: boolean;
  modelEgressConsent?: boolean;
}): {
  handle(req: MountedReviewActionInput): MountedReviewHttpResult;
  getState(): MountedConsentState;
} {
  const captureConsent = initial.captureConsent === true;
  const modelEgressConsent = initial.modelEgressConsent === true;
  let state: MountedConsentState = {
    scopeId: initial.scopeId,
    locale: "en",
    captureConsent,
    modelEgressConsent,
    previewDigest: computeConsentPreviewDigest({
      scopeId: initial.scopeId,
      captureConsent,
      modelEgressConsent,
    }),
    updatedAt: new Date().toISOString(),
  };
  let status: P75ConsentStatus = initialConsentStatus(captureConsent, modelEgressConsent);

  const snapshot = (): MountedConsentState => ({ ...state });

  const hiddenInputs = (digest: string): string =>
    `<input type="hidden" name="scopeId" value="${escapeP71Html(
      state.scopeId,
    )}"><input type="hidden" name="previewDigest" value="${escapeP71Html(digest)}">`;

  const renderControlsForm = (locale: P75Locale): string => {
    const t = (key: keyof typeof P75_EN): string => p75Text(locale, key);
    const buttons: readonly ["preview" | "grant" | "revoke" | "refuse", keyof typeof P75_EN][] = [
      ["preview", "actionPreview"],
      ["grant", "actionGrant"],
      ["revoke", "actionRevoke"],
      ["refuse", "actionRefuse"],
    ];
    return `<form class="p75-mounted-review__controls" method="post" action="/ui/consent" aria-labelledby="p75-controls-legend"><fieldset aria-describedby="p75-controls-hint"><legend id="p75-controls-legend">${escapeP71Html(
      t("controlsLegend"),
    )}</legend><p id="p75-controls-hint">${escapeP71Html(
      t("controlsHint"),
    )}</p>${hiddenInputs(
      state.previewDigest,
    )}<div class="p75-mounted-review__actions" role="group" aria-labelledby="p75-controls-legend">${buttons
      .map(
        ([action, key]) =>
          `<button type="submit" class="p75-mounted-review__button" name="action" value="${action}">${escapeP71Html(
            t(key),
          )}</button>`,
      )
      .join("")}</div></fieldset></form>`;
  };

  const renderNav = (locale: P75Locale): string => {
    const t = (key: keyof typeof P75_EN): string => p75Text(locale, key);
    return `<nav class="p75-mounted-review__nav" aria-label="${escapeP71Html(
      t("navLabel"),
    )}"><a href="/ui/review">${escapeP71Html(t("navReview"))}</a> <a href="/ui/consent">${escapeP71Html(
      t("navConsent"),
    )}</a> <a href="/ui/deletion-notice">${escapeP71Html(t("navDeletion"))}</a></nav>`;
  };

  const renderShell = (
    locale: P75Locale,
    content: string,
    notice = "",
  ): string => {
    const t = (key: keyof typeof P75_EN): string => p75Text(locale, key);
    const main = `<main class="p75-mounted-review" id="p75-mounted-review" lang="${locale}" data-p75="mounted-review" data-locale="${locale}" data-preview-digest="${escapeP71Html(
      state.previewDigest,
    )}" data-scope-id="${escapeP71Html(
      state.scopeId,
    )}">${renderNav(locale)}<p class="p75-mounted-review__digest"><span>${escapeP71Html(
      t("previewDigestLabel"),
    )}:</span> <code data-p75="preview-digest">${escapeP71Html(
      state.previewDigest,
    )}</code></p>${notice}${content}${renderControlsForm(locale)}</main>`;
    return `<!doctype html><html lang="${locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeP71Html(
      t("navLabel"),
    )}</title></head><body>${main}</body></html>`;
  };

  const renderErrorPage = (
    locale: P75Locale,
    code: P75ErrorCode,
    messageKey: keyof typeof P75_EN,
  ): string =>
    renderShell(
      locale,
      `<p class="p75-mounted-review__error" role="alert" data-p75-error="${escapeP71Html(
        code,
      )}">${escapeP71Html(p75Text(locale, messageKey))}</p>`,
    );

  const renderReviewPage = (locale: P75Locale): string => {
    const t = (key: keyof typeof P75_EN): string => p75Text(locale, key);
    const content = renderSubjectKnowledgeView({
      locale,
      id: "p75-subject-view",
      subjectName: initial.subjectLabel,
      items: [
        {
          id: `capture:${state.scopeId}`,
          label: t("captureLabel"),
          summary: state.captureConsent ? t("captureOn") : t("captureOff"),
          status: state.captureConsent ? "confirmed" : "uncertain",
          technical: { scopeId: state.scopeId, previewDigest: state.previewDigest },
        },
        {
          id: `egress:${state.scopeId}`,
          label: t("egressLabel"),
          summary: state.modelEgressConsent ? t("egressOn") : t("egressOff"),
          status: state.modelEgressConsent ? "confirmed" : "uncertain",
          technical: { scopeId: state.scopeId, previewDigest: state.previewDigest },
        },
      ],
      technical: { scopeId: state.scopeId, previewDigest: state.previewDigest },
    });
    return renderShell(locale, content);
  };

  const renderConsentPage = (
    locale: P75Locale,
    view?: {
      digest?: string;
      status?: P75ConsentStatus;
    },
  ): string => {
    const t = (key: keyof typeof P75_EN): string => p75Text(locale, key);
    const viewDigest = view?.digest ?? state.previewDigest;
    const viewStatus = view?.status ?? status;
    const rawPanel = renderModelConsentPanel({
      locale,
      id: "p75-model-consent",
      modelName: t("modelName"),
      modelId: "optional-model",
      provider: "cortex",
      consentId: `consent:${state.scopeId}`,
      status: viewStatus,
      dataSent: [],
      storage: t("storage"),
      cost: t("cost"),
      undo: t("undo"),
      action: "/ui/consent",
      method: "post",
      technical: { scopeId: state.scopeId, previewDigest: viewDigest },
    });
    const content = rawPanel.replace(
      /(<form\b[^>]*class="p71-model-consent__form"[^>]*>)/u,
      `$1${hiddenInputs(viewDigest)}`,
    );
    const proposed = view?.digest
      ? `<p class="p75-mounted-review__proposed" data-p75="proposed-preview-digest"><span>${escapeP71Html(
          t("previewDigestLabel"),
        )}:</span> <code>${escapeP71Html(view.digest)}</code></p>`
      : "";
    return renderShell(locale, `${content}${proposed}`);
  };

  const renderDeletionPage = (locale: P75Locale): string => {
    const content = renderDeletionScopeNotice({
      locale,
      id: "p75-deletion-notice",
      localStatus: "requested",
      offlineReplicas: null,
      offlineBackups: null,
      scopeId: state.scopeId,
      technical: { previewDigest: state.previewDigest },
    });
    return renderShell(locale, content);
  };

  const result = (
    statusCode: number,
    locale: P75Locale,
    body: string,
    mutated: boolean,
    errorCode?: P75ErrorCode,
  ): MountedReviewHttpResult => ({
    status: statusCode,
    contentType: P75_CONTENT_TYPE,
    body,
    mutated,
    state: snapshot(),
    ...(errorCode ? { errorCode } : {}),
  });

  const handle = (req: MountedReviewActionInput): MountedReviewHttpResult => {
    const rawPath = String((req as { path?: unknown }).path ?? "");
    const method = String((req as { method?: unknown }).method ?? "").toUpperCase();
    const requestedLocale = normalizeP71Locale(req.locale ?? state.locale);

    if (
      rawPath !== "/ui/review" &&
      rawPath !== "/ui/consent" &&
      rawPath !== "/ui/deletion-notice"
    ) {
      return result(
        404,
        requestedLocale,
        renderErrorPage(requestedLocale, "unknown_route", "errorUnknownRoute"),
        false,
        "unknown_route",
      );
    }

    const isConsent = rawPath === "/ui/consent";
    if (method !== "GET" && !(isConsent && method === "POST")) {
      return result(
        405,
        requestedLocale,
        renderErrorPage(requestedLocale, "method_not_allowed", "errorMethod"),
        false,
        "method_not_allowed",
      );
    }

    if (method === "GET") {
      const locale = requestedLocale;
      if (state.locale !== locale) state = { ...state, locale };
      const body =
        rawPath === "/ui/review"
          ? renderReviewPage(locale)
          : rawPath === "/ui/consent"
            ? renderConsentPage(locale)
            : renderDeletionPage(locale);
      return result(200, locale, body, false);
    }

    const body = req.body ?? {};
    const locale = requestedLocale;
    const rawBody = body as Record<string, unknown>;
    const own = (key: string): boolean =>
      Object.prototype.hasOwnProperty.call(rawBody, key);
    const invalidAction = (): MountedReviewHttpResult =>
      result(
        400,
        locale,
        renderErrorPage(locale, "invalid_action", "errorInvalidAction"),
        false,
        "invalid_action",
      );

    // Body shape validation precedes digest staleness: route 404, method 405,
    // action/scope/boolean shape 400, then previewDigest 409.
    if (body.scopeId !== undefined && body.scopeId !== state.scopeId) {
      return invalidAction();
    }
    for (const key of ["captureConsent", "modelEgressConsent"] as const) {
      if (own(key) && typeof rawBody[key] !== "boolean") {
        return invalidAction();
      }
    }
    const action = body.action;
    if (
      action !== "preview" &&
      action !== "grant" &&
      action !== "revoke" &&
      action !== "refuse"
    ) {
      return invalidAction();
    }
    if (
      action === "refuse" &&
      ((own("captureConsent") && rawBody["captureConsent"] === true) ||
        (own("modelEgressConsent") && rawBody["modelEgressConsent"] === true))
    ) {
      return invalidAction();
    }

    const suppliedDigest =
      typeof body.previewDigest === "string" ? body.previewDigest : "";
    const currentDigest = computeConsentPreviewDigest({
      scopeId: state.scopeId,
      captureConsent: state.captureConsent,
      modelEgressConsent: state.modelEgressConsent,
    });

    if (action === "preview") {
      const proposedCapture =
        own("captureConsent") && typeof rawBody["captureConsent"] === "boolean"
          ? rawBody["captureConsent"] === true
          : state.captureConsent;
      const proposedEgress =
        own("modelEgressConsent") && typeof rawBody["modelEgressConsent"] === "boolean"
          ? rawBody["modelEgressConsent"] === true
          : state.modelEgressConsent;
      const proposedDigest = computeConsentPreviewDigest({
        scopeId: state.scopeId,
        captureConsent: proposedCapture,
        modelEgressConsent: proposedEgress,
      });
      const proposedStatus = initialConsentStatus(proposedCapture, proposedEgress);
      if (state.locale !== locale) state = { ...state, locale };
      return result(
        200,
        locale,
        renderConsentPage(locale, { digest: proposedDigest, status: proposedStatus }),
        false,
      );
    }

    if (
      suppliedDigest.length === 0 ||
      suppliedDigest !== state.previewDigest ||
      suppliedDigest !== currentDigest
    ) {
      return result(
        409,
        locale,
        renderErrorPage(locale, "stale_preview_digest", "errorStale"),
        false,
        "stale_preview_digest",
      );
    }

    if (action === "refuse") {
      if (state.captureConsent || state.modelEgressConsent) {
        const nextDigest = computeConsentPreviewDigest({
          scopeId: state.scopeId,
          captureConsent: false,
          modelEgressConsent: false,
        });
        state = {
          scopeId: state.scopeId,
          locale,
          captureConsent: false,
          modelEgressConsent: false,
          previewDigest: nextDigest,
          updatedAt: nextIsoTimestamp(state.updatedAt),
        };
        status = "pending";
        return result(200, locale, renderConsentPage(locale), true);
      }
      return result(200, locale, renderConsentPage(locale), false);
    }

    // action is grant or revoke
    let nextCapture = state.captureConsent;
    let nextEgress = state.modelEgressConsent;
    const hasExplicitCapture = own("captureConsent") && typeof rawBody["captureConsent"] === "boolean";
    const hasExplicitEgress =
      own("modelEgressConsent") && typeof rawBody["modelEgressConsent"] === "boolean";
    if (hasExplicitCapture || hasExplicitEgress) {
      if (hasExplicitCapture) nextCapture = rawBody["captureConsent"] === true;
      if (hasExplicitEgress) nextEgress = rawBody["modelEgressConsent"] === true;
    } else if (action === "grant") {
      nextCapture = true;
      nextEgress = true;
    } else {
      nextCapture = false;
      nextEgress = false;
    }

    const nextDigest = computeConsentPreviewDigest({
      scopeId: state.scopeId,
      captureConsent: nextCapture,
      modelEgressConsent: nextEgress,
    });
    state = {
      scopeId: state.scopeId,
      locale,
      captureConsent: nextCapture,
      modelEgressConsent: nextEgress,
      previewDigest: nextDigest,
      updatedAt: nextIsoTimestamp(state.updatedAt),
    };
    if (nextEgress) status = "granted";
    else if (action === "revoke") status = "withdrawn";
    else if (nextCapture) status = "local_only";
    else status = "pending";
    return result(200, locale, renderConsentPage(locale), true);
  };

  return {
    handle,
    getState: snapshot,
  };
}
