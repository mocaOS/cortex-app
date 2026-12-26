/**
 * Wave 53 — Inspector workshop surface shell, translation injection and
 * bounded projection helpers.
 *
 * The runtime owns only the frozen display keys the Inspector renders. A19
 * injects the complete en/de locale catalog through `InspectorOptions`
 * (`locale` + `translations`); every key not injected falls back to the same
 * literal English/German value frozen in the workshop contract. No product
 * module imports the test-only contract fixture.
 */

import { WORKSHOP_FROZEN_CATALOGS } from "./p53-locales.ts";

export const WORKSHOP_UI_LOCALES = ["en", "de"] as const;
export type WorkshopUiLocale = (typeof WORKSHOP_UI_LOCALES)[number];
export type WorkshopUiTranslations = Record<string, string>;

export const WORKSHOP_UI_KEYS: readonly string[] = [
  "review.relationshipTable",
  "review.subject",
  "review.relationship",
  "review.source",
  "review.standing",
  "review.dates",
  "review.actions",
  "review.preview",
  "review.confirm",
  "review.cancel",
  "review.status",
  "review.selectEntity",
  "review.inspectQuote",
  "review.correct",
  "review.localVerified",
  "review.acknowledgedCopies",
  "review.unknownOfflineCopies",
  "review.remoteErasureUnproven",
  "review.independentSurvives",
  "review.firstRead",
  "review.pendingRepair",
  "review.emptyState",
  "review.errorState",
  "review.stalePreview",
  "review.expiryDifference",
  "review.archiveDifference",
  "review.forgetDifference",
  "review.verify",
  "answer.supported",
  "answer.partial",
  "answer.contested",
  "answer.unknown",
  "answer.reason.authorized_grant",
  "answer.reason.applicable_default",
  "answer.reason.missing_support",
  "answer.reason.ambiguous_subject",
  "answer.reason.incomplete_coverage",
  "answer.reason.conflict",
  "answer.reason.budget",
  "answer.conclusion",
  "answer.basis",
  "answer.alternatives",
  "answer.missing",
  "answer.coverage",
  "answer.policyRevision",
  "answer.dates",
  "answer.quote",
  "answer.unit",
  "answer.noConclusion",
  "status.previewed",
  "status.submitted",
  "status.cancelled",
  "status.stale",
  "status.forbidden",
  "status.scopeMismatch",
  "status.alreadySubmitted",
  "mutation.correction.label",
  "mutation.correction.confirm",
  "mutation.correction.description",
  "mutation.expiry.label",
  "mutation.expiry.confirm",
  "mutation.expiry.description",
  "mutation.archiving.label",
  "mutation.archiving.confirm",
  "mutation.archiving.description",
  "mutation.revocation.label",
  "mutation.revocation.confirm",
  "mutation.revocation.description",
  "mutation.forget.label",
  "mutation.forget.confirm",
  "mutation.forget.description",
  "error.impact_preview_stale",
  "error.impact_preview_forbidden",
  "error.impact_preview_scope_mismatch",
  "error.impact_preview_cancelled",
  "error.impact_preview_already_submitted",
  "error.impact_invalid_request",
  "error.impact_register_unavailable",
  "error.impact_mutation_unsupported",
  "error.impact_consent_required",
  "error.resolution_invalid",
  "error.resolution_unsupported",
  "error.approval_self",
  "error.approval_hash",
  "error.offline",
  "instruction.keyboard",
  "instruction.selectEntity",
  "instruction.correct",
  "instruction.verify",
  "instruction.cancel",
  "a11y.relationshipTable",
  "a11y.rowSelected",
  "a11y.previewDialog",
  "a11y.previewStatus",
  "a11y.confirmButton",
  "a11y.cancelButton",
  "a11y.focusReturn",
  "a11y.keyboardHelp",
  "a11y.colorIndependent",
  "a11y.reducedMotion",
  "a11y.zoom",
  "a11y.textOnly",
  "a11y.emptyState",
  "a11y.errorState",
  "a11y.liveStatus",
  "a11y.scopeChange",
];

const WORKSHOP_UI_MESSAGES: Record<WorkshopUiLocale, Record<string, string>> = {
  en: WORKSHOP_FROZEN_CATALOGS.en as unknown as Record<string, string>,
  de: WORKSHOP_FROZEN_CATALOGS.de as unknown as Record<string, string>,
};

/** Fallback display catalog derived from the single frozen EN/DE source of truth. */
export const WORKSHOP_UI_FALLBACK: Record<WorkshopUiLocale, Record<string, string>> = {
  en: Object.fromEntries(WORKSHOP_UI_KEYS.map((key) => [key, WORKSHOP_UI_MESSAGES.en[key] ?? key])),
  de: Object.fromEntries(WORKSHOP_UI_KEYS.map((key) => [key, WORKSHOP_UI_MESSAGES.de[key] ?? key])),
};


export function normalizeWorkshopUiLocale(value: unknown): WorkshopUiLocale {
  return value === "de" ? "de" : "en";
}

export function resolveWorkshopUiStrings(
  locale: unknown = "en",
  translations?: WorkshopUiTranslations | null,
): Record<string, string> {
  const normalized = normalizeWorkshopUiLocale(locale);
  const base = { ...WORKSHOP_UI_FALLBACK[normalized] };
  if (translations && typeof translations === "object") {
    for (const key of Object.keys(base)) {
      const injected = (translations as Record<string, unknown>)[key];
      if (typeof injected === "string" && injected.trim().length > 0) base[key] = injected;
    }
  }
  return base;
}

export function translateWorkshopUiText(
  template: string,
  params: Record<string, string | number> = {},
): string {
  return String(template).replace(/\{([A-Za-z0-9_]+)\}/gu, (whole, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : whole,
  );
}

export function translateWorkshopUiKey(
  locale: unknown,
  key: string,
  params: Record<string, string | number> = {},
  translations?: WorkshopUiTranslations | null,
): string {
  const strings = resolveWorkshopUiStrings(locale, translations);
  return translateWorkshopUiText(strings[key] ?? key, params);
}

export function workshopUiConfig(
  locale: unknown = "en",
  translations?: WorkshopUiTranslations | null,
  actorId?: string | null,
  revision?: string | null,
): {
  locale: WorkshopUiLocale;
  strings: Record<string, string>;
  actorId?: string;
  revision?: string;
} {
  const normalized = normalizeWorkshopUiLocale(locale);
  const actor = typeof actorId === "string" ? actorId.trim() : "";
  const scopeRevision = typeof revision === "string" ? revision.trim() : "";
  return {
    locale: normalized,
    strings: resolveWorkshopUiStrings(normalized, translations),
    ...(actor ? { actorId: actor } : {}),
    ...(scopeRevision ? { revision: scopeRevision } : {}),
  };
}

// ---------------------------------------------------------------------------
// Bounded shared projection (pure mirror of the Inspector client mapper)
// ---------------------------------------------------------------------------

export interface WorkshopProjectionNode {
  id?: string;
  name?: string;
  kind?: string;
  scopeId?: string;
}

export interface WorkshopProjectionEdge {
  id?: string;
  source?: string | { id?: string };
  target?: string | { id?: string };
  predicate?: string;
  relationship?: string;
  subject?: string;
  object?: string;
  value?: string;
  unit?: string;
  quote?: string;
  description?: string;
  sourceLabel?: string;
  sourceRef?: string;
  sourceUri?: string;
  evidenceId?: string;
  beliefId?: string;
  targetId?: string;
  replacementValue?: string;
  documentId?: string;
  standing?: string;
  state?: string;
  status?: string;
  validAt?: number;
  invalidAt?: number;
  recordedAt?: number;
  expiredAt?: number;
  weight?: number;
  scopeId?: string;
  actions?: string[];
  allowedActions?: string[];
}

export interface WorkshopProjectionRowInput {
  id?: string;
  edgeId?: string;
  beliefId?: string;
  evidenceId?: string;
  targetId?: string;
  replacementValue?: string;
  subjectId?: string;
  subject?: string;
  relationship?: string;
  predicate?: string;
  objectId?: string;
  object?: string;
  value?: string;
  unit?: string;
  quote?: string;
  description?: string;
  source?: string;
  sourceLabel?: string;
  sourceUri?: string;
  standing?: string;
  state?: string;
  status?: string;
  validAt?: number;
  invalidAt?: number;
  recordedAt?: number;
  expiredAt?: number;
  weight?: number;
  scopeId?: string;
  actions?: string[];
  allowedActions?: string[];
}

export interface WorkshopProjection {
  scopeId?: string;
  nodes?: WorkshopProjectionNode[];
  edges?: WorkshopProjectionEdge[];
  links?: WorkshopProjectionEdge[];
  rows?: WorkshopProjectionRowInput[];
  relationships?: WorkshopProjectionRowInput[];
  items?: WorkshopProjectionRowInput[];
  recordRows?: WorkshopProjectionRowInput[];
  resolution?: Record<string, unknown> | null;
}

export interface WorkshopProjectionRow {
  id: string;
  edgeId: string;
  subjectId: string;
  subject: string;
  subjectKind?: string;
  relationship: string;
  objectId: string;
  object: string;
  source: string;
  standing: string;
  value?: string;
  unit?: string;
  quote?: string;
  description?: string;
  evidenceId?: string;
  beliefId?: string;
  targetId?: string;
  replacementValue?: string;
  validAt?: number;
  invalidAt?: number;
  recordedAt?: number;
  expiredAt?: number;
  scopeId?: string;
  weight?: number;
  actions: string[];
}

const KNOWN_STANDINGS = new Set([
  "proposed",
  "corroborated",
  "accepted",
  "contested",
  "superseded",
  "retracted",
  "unknown",
  "supported",
  "partial",
]);

function uiText(value: unknown): string {
  if (value === undefined || value === null) return "";
  const text = String(value);
  return text.trim().length > 0 ? text : "";
}

function uiNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function uiStanding(value: unknown): string {
  const text = uiText(value).toLowerCase();
  return KNOWN_STANDINGS.has(text) ? text : "unknown";
}

function uiActions(raw: { actions?: string[]; allowedActions?: string[] }): string[] {
  const list = Array.isArray(raw.allowedActions) && raw.allowedActions.length
    ? raw.allowedActions
    : Array.isArray(raw.actions) && raw.actions.length
      ? raw.actions
      : null;
  return list ? list.map((entry) => String(entry)) : ["inspect", "correct"];
}

function endpointId(value: unknown): string {
  if (typeof value === "string") return uiText(value);
  if (value && typeof value === "object") return uiText((value as { id?: unknown }).id);
  return "";
}

function projectionRawRows(projection: WorkshopProjection): WorkshopProjectionRowInput[] | null {
  for (const key of ["rows", "relationships", "items", "recordRows"] as const) {
    const list = projection[key];
    if (Array.isArray(list) && list.length > 0) return list;
  }
  return null;
}

export function buildWorkshopProjectionRows(
  projection: WorkshopProjection | null | undefined,
): WorkshopProjectionRow[] {
  if (!projection || typeof projection !== "object") return [];
  const rawRows = projectionRawRows(projection);
  if (rawRows) {
    const rows: WorkshopProjectionRow[] = [];
    rawRows.forEach((raw, index) => {
      if (!raw || typeof raw !== "object") return;
      const id =
        uiText(raw.id) || uiText(raw.edgeId) || uiText(raw.beliefId) || `row-${index}`;
      const value = uiText(raw.value);
      const unit = uiText(raw.unit);
      const valueText = value && unit ? `${value} ${unit}` : value || unit;
      const subject =
        uiText(raw.subject) || uiText(raw.subjectId) || uiText(raw.beliefId) || id;
      const behavior = uiText(raw.relationship) || uiText(raw.predicate) || "relation";
      const object = uiText(raw.object) || valueText;
      rows.push({
        id,
        edgeId: uiText(raw.edgeId) || id,
        subjectId: uiText(raw.subjectId) || uiText(raw.beliefId) || id,
        subject,
        relationship: behavior,
        objectId: uiText(raw.objectId),
        object,
        source:
          uiText(raw.sourceLabel) ||
          uiText(raw.source) ||
          uiText(raw.sourceUri) ||
          uiText(raw.evidenceId) ||
          "",
        standing: uiStanding(raw.standing ?? raw.state ?? raw.status),
        ...(value ? { value } : {}),
        ...(unit ? { unit } : {}),
        ...(uiText(raw.quote) ? { quote: uiText(raw.quote) } : {}),
        ...(uiText(raw.description) ? { description: uiText(raw.description) } : {}),
        ...(uiText(raw.evidenceId) ? { evidenceId: uiText(raw.evidenceId) } : {}),
        ...(uiText(raw.beliefId) ? { beliefId: uiText(raw.beliefId) } : {}),
        ...(uiText(raw.targetId) ? { targetId: uiText(raw.targetId) } : {}),
        ...(uiText(raw.replacementValue) ? { replacementValue: uiText(raw.replacementValue) } : {}),
        ...(uiNumber(raw.validAt) !== undefined ? { validAt: uiNumber(raw.validAt) } : {}),
        ...(uiNumber(raw.invalidAt) !== undefined ? { invalidAt: uiNumber(raw.invalidAt) } : {}),
        ...(uiNumber(raw.recordedAt) !== undefined
          ? { recordedAt: uiNumber(raw.recordedAt) }
          : {}),
        ...(uiNumber(raw.expiredAt) !== undefined
          ? { expiredAt: uiNumber(raw.expiredAt) }
          : {}),
        ...(uiText(raw.scopeId) || uiText(projection.scopeId)
          ? { scopeId: uiText(raw.scopeId) || uiText(projection.scopeId) }
          : {}),
        ...(uiNumber(raw.weight) !== undefined ? { weight: uiNumber(raw.weight) } : {}),
        actions: uiActions(raw),
      });
    });
    return rows;
  }
  const rawNodes = Array.isArray(projection.nodes) ? projection.nodes : undefined;
  const rawEdges = Array.isArray(projection.edges)
    ? projection.edges
    : Array.isArray(projection.links)
      ? projection.links
      : [];
  const nodeMap = new Map<string, WorkshopProjectionNode>();
  for (const node of rawNodes ?? []) {
    if (!node || typeof node !== "object") continue;
    const id = uiText(node.id);
    if (id && !nodeMap.has(id)) nodeMap.set(id, node);
  }
  const rows: WorkshopProjectionRow[] = [];
  const seen = new Set<string>();
  for (const edge of rawEdges) {
    if (!edge || typeof edge !== "object") continue;
    const sourceId = endpointId(edge.source);
    const targetId = endpointId(edge.target);
    if (!sourceId || !targetId || sourceId === targetId) continue;
    const from = nodeMap.get(sourceId) ?? (rawNodes ? undefined : { id: sourceId, name: sourceId });
    const to = nodeMap.get(targetId) ?? (rawNodes ? undefined : { id: targetId, name: targetId });
    if (!from || !to) continue;
    const predicate = uiText(edge.relationship) || uiText(edge.predicate) || "relation";
    const id = uiText(edge.id) || `${sourceId}|${targetId}|${predicate}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const value = uiText(edge.value);
    const unit = uiText(edge.unit);
    const valueText = value && unit ? `${value} ${unit}` : value || unit;
    const subject = uiText(edge.subject) || uiText(from.name) || sourceId;
    const object = uiText(edge.object) || uiText(to.name) || valueText || targetId;
    const source =
      uiText(edge.sourceLabel) ||
      uiText(edge.sourceRef) ||
      uiText(edge.sourceUri) ||
      uiText(edge.documentId) ||
      uiText(edge.evidenceId) ||
      "";
    rows.push({
      id,
      edgeId: uiText(edge.id) || id,
      subjectId: sourceId,
      subject,
      ...(uiText(from.kind) ? { subjectKind: uiText(from.kind) } : {}),
      relationship: predicate,
      objectId: targetId,
      object,
      source,
      standing: uiStanding(edge.standing ?? edge.state ?? edge.status),
      ...(value ? { value } : {}),
      ...(unit ? { unit } : {}),
      ...(uiText(edge.quote) ? { quote: uiText(edge.quote) } : {}),
      ...(uiText(edge.description) ? { description: uiText(edge.description) } : {}),
      ...(uiText(edge.evidenceId) ? { evidenceId: uiText(edge.evidenceId) } : {}),
      ...(uiText(edge.beliefId) ? { beliefId: uiText(edge.beliefId) } : {}),
      ...(uiText(edge.targetId) ? { targetId: uiText(edge.targetId) } : {}),
      ...(uiText(edge.replacementValue) ? { replacementValue: uiText(edge.replacementValue) } : {}),
      ...(uiNumber(edge.validAt) !== undefined ? { validAt: uiNumber(edge.validAt) } : {}),
      ...(uiNumber(edge.invalidAt) !== undefined ? { invalidAt: uiNumber(edge.invalidAt) } : {}),
      ...(uiNumber(edge.recordedAt) !== undefined ? { recordedAt: uiNumber(edge.recordedAt) } : {}),
      ...(uiNumber(edge.expiredAt) !== undefined ? { expiredAt: uiNumber(edge.expiredAt) } : {}),
      ...(uiText(edge.scopeId) || uiText(projection.scopeId)
        ? { scopeId: uiText(edge.scopeId) || uiText(projection.scopeId) }
        : {}),
      ...(uiNumber(edge.weight) !== undefined ? { weight: uiNumber(edge.weight) } : {}),
      actions: uiActions(edge),
    });
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Static shell markup (en/de labels come from the injected catalog)
// ---------------------------------------------------------------------------

function escapeUi(value: unknown): string {
  return String(value ?? "")
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&#39;");
}

export function renderWorkshopUiShell(options: {
  locale?: unknown;
  translations?: WorkshopUiTranslations | null;
} = {}): string {
  const locale = normalizeWorkshopUiLocale(options.locale);
  const strings = resolveWorkshopUiStrings(locale, options.translations);
  const t = (key: string): string => strings[key] ?? key;
  const columns = [
    ["subject", t("review.subject")],
    ["relationship", t("review.relationship")],
    ["source", t("review.source")],
    ["standing", t("review.standing")],
    ["dates", t("review.dates")],
    ["actions", t("review.actions")],
  ] as const;
  const headerCells = columns
    .map(
      ([column, label]) =>
        `<th scope="col" role="columnheader" data-column="${column}">${escapeUi(label)}</th>`,
    )
    .join("");
  return `<section class="p53-workshop" id="workshop-panel" aria-labelledby="relationship-table-title" data-locale="${locale}">
      <header class="p53-workshop__header">
        <h3 id="relationship-table-title" class="p53-workshop__title">${escapeUi(t("review.relationshipTable"))}</h3>
        <p id="relationship-table-help" class="p53-workshop__help">${escapeUi(t("a11y.keyboardHelp"))}</p>
        <p id="a11y-color-independent" class="p53-workshop__note">${escapeUi(t("a11y.colorIndependent"))}</p>
      </header>
      <label class="field p53-workshop__search" for="relationship-search">
        <span class="field__label">${escapeUi(t("a11y.relationshipTable"))}</span>
        <input id="relationship-search" class="input" type="search" autocomplete="off" spellcheck="false" placeholder="${escapeUi(t("review.selectEntity"))}" aria-label="${escapeUi(t("a11y.relationshipTable"))}" aria-controls="relationship-table" />
      </label>
      <div class="p53-workshop__resolution" id="workshop-resolution" role="status" aria-live="polite" aria-atomic="true" hidden></div>
      <div class="p53-table-scroll" role="group" aria-label="${escapeUi(t("a11y.relationshipTable"))}">
        <table id="relationship-table" class="p53-relationship-table" role="grid" aria-label="${escapeUi(t("a11y.relationshipTable"))}" aria-describedby="relationship-table-help" aria-colcount="6" aria-rowcount="1" data-locale="${locale}" data-state="empty">
          <caption>${escapeUi(t("review.relationshipTable"))}</caption>
          <thead><tr role="row">${headerCells}</tr></thead>
          <tbody id="relationship-table-body"></tbody>
        </table>
      </div>
      <p id="relationship-table-status" class="p53-workshop__table-status" role="status" aria-live="polite" aria-atomic="true">${escapeUi(t("a11y.emptyState"))}</p>
      <div id="relationship-table-state" class="p53-workshop__state" hidden></div>
    </section>
    <p id="impact-status" class="p53-impact-status" role="status" aria-live="polite" aria-atomic="true" aria-label="${escapeUi(t("a11y.previewStatus"))}">${escapeUi(t("review.status"))}</p>
    <div id="impact-preview" class="p53-impact-dialog" role="dialog" aria-modal="true" aria-labelledby="impact-preview-title" aria-describedby="impact-preview-description" data-locale="${locale}" data-state="closed" hidden>
      <div class="p53-impact-dialog__panel">
        <p class="p53-impact-dialog__eyebrow">${escapeUi(t("review.status"))}</p>
        <h3 id="impact-preview-title" class="p53-impact-dialog__title">${escapeUi(t("review.preview"))}</h3>
        <p id="impact-preview-description" class="p53-impact-dialog__description">${escapeUi(t("instruction.correct"))}</p>
        <div id="impact-preview-body" class="p53-impact-dialog__body"></div>
        <p id="impact-remote-erasure" class="p53-impact-dialog__note">${escapeUi(t("review.remoteErasureUnproven"))}</p>
        <div class="dialog__actions p53-impact-dialog__actions">
          <button type="button" id="impact-cancel" class="btn" aria-label="${escapeUi(t("a11y.cancelButton"))}">${escapeUi(t("review.cancel"))}</button>
          <button type="button" id="impact-confirm" class="btn btn--accent" aria-label="${escapeUi(t("a11y.confirmButton"))}">${escapeUi(t("review.confirm"))}</button>
        </div>
      </div>
    </div>`;
}

export const WORKSHOP_UI_CSS = `
.p53-workshop {
  position: absolute; left: 1rem; top: 4.75rem; z-index: 9;
  display: flex; flex-direction: column; gap: 0.5rem;
  width: clamp(18rem, 38vw, 42rem); max-width: calc(100vw - 2rem);
  max-height: calc(100% - 6rem); overflow: auto;
  padding: 0.75rem; border: 1px solid var(--line-strong);
  border-radius: var(--radius); background: rgba(19, 19, 21, 0.94);
  color: var(--ink); font: inherit; min-width: 0;
}
.p53-workshop__header { display: flex; flex-direction: column; gap: 0.25rem; }
.p53-workshop__title { margin: 0; font-size: 0.95rem; font-weight: 600; }
.p53-workshop__help, .p53-workshop__note, .p53-workshop__table-status, .p53-workshop__state {
  margin: 0; font-size: 0.78rem; line-height: 1.45; color: var(--ink-dim);
}
.p53-workshop__resolution { display: flex; flex-direction: column; gap: 0.2rem; font-size: 0.8rem; line-height: 1.45; }
.p53-workshop__resolution p { margin: 0; }
.p53-workshop__answer-state { font-weight: 600; }
.p53-workshop__quote { color: var(--ink-dim); overflow-wrap: anywhere; }
.p53-workshop__search .input { width: 100%; }
.p53-table-scroll { max-width: 100%; overflow-x: auto; }
.p53-relationship-table { width: 100%; border-collapse: collapse; font-size: 0.82rem; }
.p53-relationship-table caption { text-align: left; font-size: 0.78rem; color: var(--ink-dim); padding: 0.25rem 0 0.4rem; }
.p53-relationship-table th, .p53-relationship-table td {
  text-align: left; vertical-align: top; padding: 0.45rem 0.55rem;
  border-bottom: 0.0625rem solid var(--line-strong); overflow-wrap: anywhere;
}
.p53-relationship-table th { font-weight: 600; font-size: 0.76rem; color: var(--ink-dim); }
.p53-relationship-table tbody tr { cursor: pointer; }
.p53-relationship-table tbody tr[data-selected="true"] { outline: 0.125rem solid var(--accent); outline-offset: -0.125rem; }
.p53-relationship-table tbody tr:focus-visible,
.p53-relationship-table tbody tr:focus,
.p53-action:focus-visible,
.p53-action:focus,
.p53-impact-dialog button:focus-visible,
.p53-impact-dialog button:focus {
  outline: 0.1875rem solid var(--accent); outline-offset: 0.125rem;
}
.p53-action {
  font: inherit; font-size: 0.76rem; padding: 0.25rem 0.5rem; margin: 0 0.25rem 0.25rem 0;
  border: 0.0625rem solid var(--line-strong); border-radius: var(--radius-sm);
  background: transparent; color: var(--ink); cursor: pointer;
}
.p53-action:hover { border-color: var(--accent); }
.p53-relationship-table__predicate { font-weight: 600; }
.p53-relationship-table__date { display: block; }
.p53-relationship-table__details, .p53-relationship-table__quote { display: block; font-size: 0.76rem; color: var(--ink-dim); }
.p53-impact-status { margin: 0.4rem 0 0; font-size: 0.8rem; color: var(--ink-dim); }
.p53-impact-dialog {
  position: fixed; inset: 0; z-index: 60; display: flex;
  align-items: center; justify-content: center; padding: 1rem;
  background: rgba(0, 0, 0, 0.62);
}
.p53-impact-dialog[hidden] { display: none !important; }
.p53-impact-dialog__panel {
  width: min(34rem, 100%); max-height: calc(100vh - 2rem); overflow: auto;
  display: flex; flex-direction: column; gap: 0.75rem; padding: 1.25rem;
  border: 1px solid var(--line-strong); border-radius: var(--radius);
  background: var(--surface); box-shadow: var(--shadow); color: var(--ink);
}
.p53-impact-dialog__eyebrow { margin: 0; font-size: 0.7rem; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); }
.p53-impact-dialog__title { margin: 0; font-size: 1.15rem; }
.p53-impact-dialog__description, .p53-impact-dialog__body, .p53-impact-dialog__note { margin: 0; font-size: 0.84rem; line-height: 1.5; color: var(--ink-dim); }
.p53-impact-dialog__body { display: flex; flex-direction: column; gap: 0.35rem; }
.p53-impact-dialog__body p { margin: 0; }
.p53-impact-dialog__actions { margin-top: 0.25rem; }
body:not(.is-graph-view) .p53-workshop {
  position: static; width: auto; max-width: none; max-height: none;
}
@media (prefers-reduced-motion: reduce) {
  .p53-workshop, .p53-workshop *, .p53-impact-dialog, .p53-impact-dialog * {
    animation: none !important; transition: none !important; scroll-behavior: auto !important;
  }
}
`;
