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

export type MountedReviewPath =
  | "/ui/review"
  | "/ui/consent"
  | "/ui/deletion-notice"
  | "/ui/review/refresh-preview"
  | "/ui/review/refresh_preview"
  | "/ui/review/open_evidence"
  | "/ui/review/open-evidence"
  | "/ui/review/evidence"
  | `/ui/review/evidence/${string}`;

export interface MountedConsentState {
  scopeId: string;
  locale: "en" | "de";
  captureConsent: boolean;
  modelEgressConsent: boolean;
  previewDigest: string;
  updatedAt: string;
}

export type MountedReviewView = "review" | "refresh_preview" | "open_evidence";

export interface MountedReviewItem {
  id?: string;
  evidenceId?: string;
  beliefId?: string;
  kind?: string;
  label?: string;
  title?: string;
  scope?: string;
  scopeId?: string;
  grant?: string | boolean;
  access?: string | boolean;
  allowed?: boolean;
  accessible?: boolean;
  revoked?: boolean;
  accessRevoked?: boolean;
  quote?: string;
  sourceQuote?: string;
  source?: string | { quote?: string; revision?: string | number };
  revision?: string | number;
  changeReason?: string;
  reason?: string;
  affectedSection?: string;
  section?: string;
  jobState?: string;
  jobStatus?: string;
  selected?: boolean;
}

export interface MountedReviewSnapshot {
  scope?: string | { id?: string; scopeId?: string; name?: string };
  scopeId?: string;
  grant?: string | boolean | { status?: string; state?: string };
  access?: string | boolean;
  allowed?: boolean;
  accessible?: boolean;
  revoked?: boolean;
  accessRevoked?: boolean;
  items?: readonly MountedReviewItem[];
  evidence?: readonly MountedReviewItem[];
  beliefs?: readonly MountedReviewItem[];
  sections?: readonly MountedReviewItem[];
  pageSections?: readonly MountedReviewItem[];
  selectedId?: string;
  selected?: string;
  revision?: string | number;
  changeReason?: string;
  affectedSection?: string;
  jobState?: string;
}

export interface MountedReviewActionInput {
  path: MountedReviewPath | string;
  method: "GET" | "POST";
  locale?: string;
  view?: MountedReviewView | string;
  format?: "html" | "json";
  accept?: string;
  selectedId?: string;
  selectedItemId?: string;
  selected?: string;
  evidenceId?: string;
  evidence?: string;
  itemId?: string;
  item?: string;
  id?: string;
  query?: Record<string, string | undefined>;
  snapshot?: MountedReviewSnapshot;
  body?: {
    scopeId?: string;
    action?: "grant" | "revoke" | "refuse" | "preview" | string;
    view?: string;
    previewDigest?: string;
    captureConsent?: boolean;
    modelEgressConsent?: boolean;
    selectedId?: string;
    selectedItemId?: string;
    selected?: string;
    evidenceId?: string;
    evidence?: string;
    itemId?: string;
    item?: string;
    id?: string;
    snapshot?: MountedReviewSnapshot;
  } | null;
}

export interface MountedReviewHttpResult {
  status: number;
  contentType: string;
  body: string;
  mutated: boolean;
  state: MountedConsentState;
  selectedId?: string | null;
  view?: MountedReviewView;
  cacheCleared?: boolean;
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
  liveHeading: "Live scope section",
  liveRevoked: "Access revoked. Cached content was cleared.",
  liveEmpty: "No accessible evidence, belief or page section is selected.",
  scopeField: "Scope",
  grantField: "Grant",
  quoteField: "Source quote",
  revisionField: "Revision",
  reasonField: "Change reason",
  sectionField: "Affected section",
  jobStateField: "Job state",
  openEvidenceAction: "Open evidence",
  refreshPreviewAction: "Refresh preview",
  backToReview: "Back to review",
  preservedStatus: "Selected item preserved across refresh.",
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
  liveHeading: "Live-Bereichsabschnitt",
  liveRevoked: "Zugriff widerrufen. Zwischengespeicherte Inhalte wurden gelöscht.",
  liveEmpty: "Kein zugänglicher Beleg, Glaube oder Seitenabschnitt ausgewählt.",
  scopeField: "Bereich",
  grantField: "Freigabe",
  quoteField: "Quellzitat",
  revisionField: "Revision",
  reasonField: "Änderungsgrund",
  sectionField: "Betroffene Sektion",
  jobStateField: "Auftragsstatus",
  openEvidenceAction: "Beleg öffnen",
  refreshPreviewAction: "Aktualisierungsvorschau",
  backToReview: "Zurück zur Übersicht",
  preservedStatus: "Ausgewähltes Element bleibt bei der Aktualisierung erhalten.",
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

interface P75LiveItem {
  id: string;
  kind: string;
  label: string;
  scope: string;
  grant: string;
  quote: string;
  revision: string;
  changeReason: string;
  affectedSection: string;
  jobState: string;
  accessible: boolean;
}

function p75Record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function p75TextOf(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return "";
}

function p75GrantText(value: unknown): string {
  if (typeof value === "boolean") return value ? "granted" : "revoked";
  if (typeof value === "string") return value.trim();
  const record = p75Record(value);
  return p75GrantText(record["status"] ?? record["state"] ?? record["grant"] ?? record["access"] ?? "");
}

function p75IsRevoked(value: unknown): boolean {
  if (value === false) return true;
  const normalized = p75GrantText(value).toLowerCase().replace(/[\s-]+/gu, "_");
  return ["revoked", "withdrawn", "denied", "none", "false", "no_access", "access_revoked"].includes(normalized);
}

function p75DomId(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9_-]+/gu, "-").replace(/^-+|-+$/gu, "");
  return cleaned.length > 0 ? cleaned : "item";
}

function p75NormalizeView(value: unknown): MountedReviewView {
  const raw = typeof value === "string" ? value.trim().toLowerCase().replace(/[\s-]+/gu, "_") : "";
  if (raw === "refresh_preview" || raw === "refresh" || raw === "preview_refresh") return "refresh_preview";
  if (raw === "open_evidence" || raw === "evidence" || raw === "open_quote") return "open_evidence";
  return "review";
}

function p75NormalizeSnapshot(
  raw: MountedReviewSnapshot | undefined,
  fallbackScope: string,
  fallbackGrant: string,
): { revoked: boolean; items: P75LiveItem[]; selectedId: string; scope: string; grant: string } {
  const snap = p75Record(raw);
  const scopeRecord = p75Record(snap["scope"]);
  const scope =
    p75TextOf(scopeRecord["id"], scopeRecord["scopeId"], scopeRecord["name"], snap["scopeId"], snap["scope"], fallbackScope) ||
    fallbackScope;
  const rawGrant = snap["grant"] ?? snap["grantState"] ?? snap["grant_state"] ?? snap["access"];
  const grant = p75GrantText(rawGrant) || fallbackGrant;
  const revoked =
    snap["accessRevoked"] === true ||
    snap["revoked"] === true ||
    snap["allowed"] === false ||
    snap["accessible"] === false ||
    snap["authorized"] === false ||
    p75IsRevoked(rawGrant) ||
    p75IsRevoked(snap["grantState"] ?? snap["grant_state"] ?? snap["accessState"]);
  const rawItems: unknown[] = [];
  for (const key of ["items", "evidence", "belief", "beliefs", "sections", "pageSection", "pageSections", "page_sections"]) {
    const value = snap[key];
    if (Array.isArray(value)) rawItems.push(...value);
  }
  if (rawItems.length === 0 && p75TextOf(snap["quote"], snap["sourceQuote"]) !== "") rawItems.push(snap);
  let itemSelected = "";
  const items = rawItems.map((entry, index): P75LiveItem => {
    const item = p75Record(entry);
    const source = p75Record(item["source"]);
    const id =
      p75TextOf(item["id"], item["evidenceId"], item["evidence_id"], item["beliefId"], item["belief_id"], item["sectionId"], item["sectionKey"], item["slug"], item["key"]) ||
      `item-${index + 1}`;
    if (itemSelected.length === 0 && item["selected"] === true) itemSelected = id;
    const ownGrant = item["grant"] ?? item["grantState"] ?? item["grant_state"] ?? item["access"];
    const itemRevoked =
      revoked ||
      item["revoked"] === true ||
      item["accessRevoked"] === true ||
      item["allowed"] === false ||
      item["accessible"] === false ||
      item["authorized"] === false ||
      (ownGrant !== undefined && p75IsRevoked(ownGrant)) ||
      p75IsRevoked(item["grantState"] ?? item["grant_state"] ?? item["accessState"]);
    return {
      id,
      kind: p75TextOf(item["kind"], item["type"], "evidence"),
      label: p75TextOf(item["label"], item["title"], item["name"], item["heading"], item["section"], id),
      scope: p75TextOf(item["scope"], item["scopeId"], scope) || scope,
      grant: p75GrantText(ownGrant) || grant,
      quote: p75TextOf(item["quote"], item["sourceQuote"], item["source_quote"], item["summary"], item["excerpt"], item["text"], source["quote"], source["text"]),
      revision: p75TextOf(item["revision"], item["rev"], item["evidenceRevision"], item["sourceRevision"], source["revision"], snap["revision"]),
      changeReason: p75TextOf(item["changeReason"], item["change_reason"], item["reason"], snap["changeReason"], snap["change_reason"]),
      affectedSection: p75TextOf(item["affectedSection"], item["affected_section"], item["section"], item["sectionKey"], item["pageSection"], snap["affectedSection"], snap["affected_section"]),
      jobState: p75TextOf(item["jobState"], item["job_state"], item["jobStatus"], item["job_status"], snap["jobState"], snap["job_state"]),
      accessible: !itemRevoked,
    };
  });
  return {
    revoked,
    items,
    selectedId: p75TextOf(snap["selectedId"], snap["selected"], snap["focusId"], snap["focus"]) || itemSelected,
    scope,
    grant,
  };
}

export function createMountedAccessibleReviewRouter(initial: {
  scopeId: string;
  subjectLabel: string;
  captureConsent?: boolean;
  modelEgressConsent?: boolean;
  snapshot?: MountedReviewSnapshot;
}): {
  handle(req: MountedReviewActionInput): MountedReviewHttpResult;
  getState(): MountedConsentState;
  getSelection(): string | null;
  getViewState(): { selectedId: string | null; cachedCount: number; cacheCleared: boolean };
  updateSnapshot(snapshot: MountedReviewSnapshot): void;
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
  const evidenceCache = new Map<string, P75LiveItem>();
  let cachedItems: P75LiveItem[] = [];
  let selectedId: string | null = null;
  let cacheCleared = false;
  let consentRevoked = false;
  let snapshotRevoked = false;
  let liveScope = state.scopeId;
  let liveGrant = state.modelEgressConsent ? "granted" : state.captureConsent ? "local_only" : "pending";
  let currentSnapshot: MountedReviewSnapshot | undefined = initial.snapshot;

  const applySnapshot = (next: MountedReviewSnapshot | undefined, preserveSelection = true): void => {
    currentSnapshot = next;
    const fallbackGrant = state.modelEgressConsent ? "granted" : state.captureConsent ? "local_only" : "pending";
    const normalized = p75NormalizeSnapshot(next, state.scopeId, fallbackGrant);
    liveScope = normalized.scope;
    liveGrant = normalized.grant;
    evidenceCache.clear();
    cachedItems = [];
    snapshotRevoked = normalized.revoked || consentRevoked;
    if (normalized.revoked || consentRevoked) {
      if (normalized.revoked) cacheCleared = true;
      selectedId = null;
      return;
    }
    for (const item of normalized.items) {
      if (item.accessible) evidenceCache.set(item.id, item);
    }
    cachedItems = [...evidenceCache.values()];
    const requested = preserveSelection ? selectedId ?? normalized.selectedId : normalized.selectedId;
    selectedId = requested.length > 0 && evidenceCache.has(requested) ? requested : null;
  };
  applySnapshot(initial.snapshot);

  const selectEvidence = (requested: string): P75LiveItem | null => {
    if (requested.length === 0) return selectedId ? evidenceCache.get(selectedId) ?? null : null;
    const found = evidenceCache.get(requested);
    if (found) {
      selectedId = found.id;
      return found;
    }
    if (selectedId !== null) cacheCleared = true;
    selectedId = null;
    return null;
  };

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

  const renderLiveReview = (locale: P75Locale, view: MountedReviewView): string => {
    const t = (key: keyof typeof P75_EN): string => p75Text(locale, key);
    const selected = selectedId ? evidenceCache.get(selectedId) : undefined;
    const items = view === "open_evidence" ? (selected ? [selected] : []) : cachedItems;
    const field = (key: keyof typeof P75_EN, name: string, value: string): string =>
      `<p class="p75-mounted-review__field"><span class="p75-mounted-review__label">${escapeP71Html(
        t(key),
      )}:</span> <span data-p75-field="${name}">${escapeP71Html(value)}</span></p>`;
    const statusText = snapshotRevoked
      ? t("liveRevoked")
      : items.length === 0
        ? t("liveEmpty")
        : selectedId
          ? view === "refresh_preview"
            ? t("preservedStatus")
            : `${t("revisionField")}: ${selected?.revision ?? ""} ${t("jobStateField")}: ${selected?.jobState ?? ""}`.trim()
          : "";
    const selectedQuery = selectedId ? `&amp;selected=${encodeURIComponent(selectedId)}` : "";
    const actions = `<p class="p75-mounted-review__live-actions"><a href="/ui/review?view=refresh_preview${selectedQuery}" data-p75-action="refresh_preview" tabindex="0">${escapeP71Html(
      t("refreshPreviewAction"),
    )}</a> <a href="/ui/review" data-p75-action="back" tabindex="0">${escapeP71Html(
      t("backToReview"),
    )}</a></p>`;
    const rendered =
      items.length === 0
        ? `<p class="p75-mounted-review__live-status" role="status" aria-live="polite" aria-atomic="true" data-p75="status-reason">${escapeP71Html(
            statusText,
          )}</p>`
        : items
            .map((item, index) => {
              const isSelected = item.id === selectedId;
              const labelId = `p75-live-label-${index + 1}`;
              const itemId = `p75-live-item-${index + 1}`;
              const focusAttrs = isSelected
                ? ` tabindex="-1" data-selected="true" data-p75-focus="true" data-p75-focus-target="true" aria-current="true"`
                : "";
              const openHref = `/ui/review?view=open_evidence&amp;selected=${encodeURIComponent(item.id)}`;
              return `<article class="p75-mounted-review__live-item" id="${itemId}" aria-labelledby="${labelId}" data-item-id="${escapeP71Html(
                item.id,
              )}" data-item-kind="${escapeP71Html(item.kind)}" data-accessible="true"${focusAttrs}><h3 id="${labelId}">${escapeP71Html(
                item.label,
              )}</h3>${field("scopeField", "scope", item.scope)}${field(
                "grantField",
                "grant",
                item.grant,
              )}<p class="p75-mounted-review__field"><span class="p75-mounted-review__label">${escapeP71Html(
                t("quoteField"),
              )}:</span></p><blockquote data-p75-field="quote">${escapeP71Html(item.quote)}</blockquote>${field(
                "revisionField",
                "revision",
                item.revision,
              )}${field("reasonField", "changeReason", item.changeReason)}${field(
                "sectionField",
                "affectedSection",
                item.affectedSection,
              )}${field("jobStateField", "jobState", item.jobState)}<p><a href="${openHref}" data-p75-action="open_evidence" data-evidence-id="${escapeP71Html(
                item.id,
              )}" aria-current="${isSelected ? "true" : "false"}" tabindex="0">${escapeP71Html(
                t("openEvidenceAction"),
              )}</a></p></article>`;
            })
            .join("");
    return `<section class="p75-mounted-review__live" id="p75-live-section" role="region" aria-labelledby="p75-live-title" data-p75="live-section" data-p75-view="${view}" data-selected-id="${escapeP71Html(
      selectedId ?? "",
    )}" data-live-revoked="${snapshotRevoked ? "true" : "false"}"><h2 id="p75-live-title">${escapeP71Html(
      t("liveHeading"),
    )}</h2><p class="p75-mounted-review__live-summary"><span class="p75-mounted-review__label">${escapeP71Html(
      t("scopeField"),
    )}:</span> <span data-p75-field="live-scope">${escapeP71Html(liveScope)}</span> <span class="p75-mounted-review__label">${escapeP71Html(
      t("grantField"),
    )}:</span> <span data-p75-field="live-grant">${escapeP71Html(liveGrant)}</span></p>${actions}${statusText && items.length > 0 ? `<p class="p75-mounted-review__selection-status" role="status" aria-live="polite" data-p75="selection-status">${escapeP71Html(statusText)}</p>` : ""}${rendered}</section>`;
  };

  const renderReviewPage = (locale: P75Locale, view: MountedReviewView = "review"): string => {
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
    return renderShell(locale, `${content}${renderLiveReview(locale, view)}`);
  };

  const liveJson = (locale: P75Locale, view: MountedReviewView): string => {
    const selected = selectedId ? evidenceCache.get(selectedId) : undefined;
    const items = view === "open_evidence" ? (selected ? [selected] : []) : cachedItems;
    const payload = {
      schema: P75_MOUNTED_REVIEW_SCHEMA,
      view,
      locale,
      scope: liveScope,
      grant: liveGrant,
      revoked: snapshotRevoked,
      cacheCleared,
      selectedId,
      selectionPreserved: selectedId !== null && view === "refresh_preview",
      statusReason: snapshotRevoked
        ? p75Text(locale, "liveRevoked")
        : items.length === 0
          ? p75Text(locale, "liveEmpty")
          : selected
            ? p75Text(locale, "preservedStatus")
            : "",
      items: items.map((item) => ({
        id: item.id,
        kind: item.kind,
        label: item.label,
        scope: item.scope,
        grant: item.grant,
        quote: item.quote,
        revision: item.revision,
        changeReason: item.changeReason,
        affectedSection: item.affectedSection,
        jobState: item.jobState,
        accessible: item.accessible,
      })),
      focusId: selectedId ? `p75-live-item-${Math.max(0, cachedItems.findIndex((item) => item.id === selectedId)) + 1}` : null,
    };
    return JSON.stringify(payload);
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
    selectedId,
    cacheCleared,
    ...(errorCode ? { errorCode } : {}),
  });

  const handle = (req: MountedReviewActionInput): MountedReviewHttpResult => {
    const rawInput = String((req as { path?: unknown }).path ?? "");
    const [rawPathname, rawQuery = ""] = rawInput.split("?", 2);
    let rawPath = rawPathname ?? "";
    const params = new URLSearchParams(rawQuery);
    for (const [key, value] of Object.entries(req.query ?? {})) {
      if (value !== undefined) params.set(key, value);
    }
    const bodyRecord = p75Record(req.body);
    let explicitView = p75TextOf(
      req.view,
      params.get("view"),
      params.get("mode"),
      bodyRecord["view"],
      params.get("action"),
      bodyRecord["action"],
    );
    let explicitSelection = p75TextOf(
      req.evidenceId,
      req.selectedId,
      req.selectedItemId,
      req.itemId,
      req.selected,
      req.evidence,
      req.item,
      req.id,
      params.get("evidenceId"),
      params.get("selectedId"),
      params.get("selectedItemId"),
      params.get("itemId"),
      params.get("evidence"),
      params.get("selected"),
      params.get("item"),
      params.get("id"),
      bodyRecord["evidenceId"],
      bodyRecord["selectedId"],
      bodyRecord["selectedItemId"],
      bodyRecord["itemId"],
      bodyRecord["evidence"],
      bodyRecord["selected"],
      bodyRecord["item"],
      bodyRecord["id"],
    );
    if (rawPath === "/ui/review/refresh-preview" || rawPath === "/ui/review/refresh_preview") {
      rawPath = "/ui/review";
      explicitView = "refresh_preview";
    } else if (
      rawPath === "/ui/review/open_evidence" ||
      rawPath === "/ui/review/open-evidence" ||
      rawPath === "/ui/review/evidence"
    ) {
      rawPath = "/ui/review";
      explicitView = "open_evidence";
    } else if (rawPath.startsWith("/ui/review/evidence/")) {
      explicitSelection = decodeURIComponent(rawPath.slice("/ui/review/evidence/".length));
      rawPath = "/ui/review";
      explicitView = "open_evidence";
    }
    const method = String((req as { method?: unknown }).method ?? "").toUpperCase();
    const requestedLocale = normalizeP71Locale(req.locale ?? state.locale);
    const requestSnapshot =
      req.snapshot ??
      (bodyRecord["snapshot"] && typeof bodyRecord["snapshot"] === "object"
        ? (bodyRecord["snapshot"] as MountedReviewSnapshot)
        : undefined);
    if (requestSnapshot) applySnapshot(requestSnapshot);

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
      if (rawPath === "/ui/review") {
        if (explicitSelection.length > 0) selectEvidence(explicitSelection);
        const view = p75NormalizeView(explicitView);
        const wantsJson =
          req.format === "json" ||
          p75TextOf(params.get("format")).toLowerCase() === "json" ||
          (typeof req.accept === "string" && req.accept.toLowerCase().includes("application/json"));
        if (wantsJson) {
          return {
            status: 200,
            contentType: "application/json; charset=utf-8",
            body: liveJson(locale, view),
            mutated: false,
            state: snapshot(),
            selectedId,
            view,
            cacheCleared,
          };
        }
        return {
          status: 200,
          contentType: P75_CONTENT_TYPE,
          body: renderReviewPage(locale, view),
          mutated: false,
          state: snapshot(),
          selectedId,
          view,
          cacheCleared,
        };
      }
      const body =
        rawPath === "/ui/consent" ? renderConsentPage(locale) : renderDeletionPage(locale);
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
        consentRevoked = true;
        snapshotRevoked = true;
        liveGrant = "revoked";
        evidenceCache.clear();
        cachedItems = [];
        selectedId = null;
        cacheCleared = true;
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
    if (action === "revoke") {
      consentRevoked = true;
      snapshotRevoked = true;
      liveGrant = "revoked";
      evidenceCache.clear();
      cachedItems = [];
      selectedId = null;
      cacheCleared = true;
    } else {
      consentRevoked = false;
      applySnapshot(currentSnapshot, true);
    }
    return result(200, locale, renderConsentPage(locale), true);
  };

  return {
    handle,
    getState: snapshot,
    getSelection: () => selectedId,
    getViewState: () => ({ selectedId, cachedCount: evidenceCache.size, cacheCleared }),
    updateSnapshot: (next: MountedReviewSnapshot) => applySnapshot(next),
  };
}
