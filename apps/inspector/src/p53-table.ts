/**
 * Wave 53 — standalone accessible relationship table.
 *
 * The component sits over the existing bounded `/v1/graph/core` projection
 * (`nodes` + `edges` from the authorized core subgraph). It never fetches an
 * unbounded graph: `buildRelationshipProjectionPath()` clamps the requested
 * node limit to the daemon's 1..500 bound, `buildRelationshipRows()` only uses
 * endpoints present in the supplied projection, and the DOM controller
 * discards superseded replies and clears stale rows when the scope or
 * authorization context changes.
 *
 * Rendering uses native table semantics (`role="grid"`, column headers,
 * captions, roving `tabindex`, live status) and only `textContent` /
 * `setAttribute` in the DOM path. Standing is always written as text, never by
 * color alone. CSS uses relative units, wraps/scrolls horizontally for zoom and
 * text-only use, shows a visible focus outline and disables motion under
 * `prefers-reduced-motion`.
 */

export const RELATIONSHIP_TABLE_ID = "relationship-table";
export const RELATIONSHIP_TABLE_STYLE_ID = "relationship-table-style";
export const MAX_RELATIONSHIP_PROJECTION_LIMIT = 500;
export const DEFAULT_RELATIONSHIP_PROJECTION_LIMIT = 120;
export const MAX_RELATIONSHIP_ROWS = 1_500;

export const RELATIONSHIP_TABLE_LOCALES = ["en", "de"] as const;
export type RelationshipLocale = (typeof RELATIONSHIP_TABLE_LOCALES)[number];

export const RELATIONSHIP_STANDINGS = [
  "proposed",
  "corroborated",
  "accepted",
  "contested",
  "superseded",
  "retracted",
  "unknown",
] as const;
export type RelationshipStanding = (typeof RELATIONSHIP_STANDINGS)[number];

// ---------------------------------------------------------------------------
// Local structural types (matching the core `/v1/graph/core` projection)
// ---------------------------------------------------------------------------

export interface BoundedGraphNode {
  id: string;
  name?: string;
  kind?: string;
  description?: string;
  aliases?: string[];
  degree?: number;
  docFreq?: number;
  scopeId?: string;
}

export interface BoundedGraphEdgeEndpoint {
  id: string;
}

export interface BoundedGraphEdge {
  id?: string;
  source: string | BoundedGraphEdgeEndpoint;
  target: string | BoundedGraphEdgeEndpoint;
  predicate?: string;
  weight?: number;
  description?: string;
  scopeId?: string;
  /** Additive provenance/standing/date fields when the shared projection carries them. */
  sourceLabel?: string;
  sourceRef?: string;
  documentId?: string;
  evidenceId?: string;
  sourceUri?: string;
  document?: string;
  sourceDocument?: string;
  standing?: string;
  validAt?: number;
  invalidAt?: number;
  recordedAt?: number;
  expiredAt?: number;
  value?: string;
  unit?: string;
  quote?: string;
}

export interface BoundedGraphProjection {
  scopeId?: string;
  scopesQueried?: string[];
  nodes?: BoundedGraphNode[];
  edges?: BoundedGraphEdge[];
  limit?: number;
  connectedOnly?: boolean;
  stats?: Record<string, unknown>;
  communities?: number;
}

export interface RelationshipRow {
  id: string;
  edgeId: string;
  subjectId: string;
  subject: string;
  subjectKind?: string;
  /** Predicate text from the bounded edge (never translated). */
  relationship: string;
  predicate: string;
  objectId: string;
  object: string;
  objectKind?: string;
  /** Explicit provenance label when the projection carries one; otherwise "". */
  source: string;
  standing: RelationshipStanding;
  validAt?: number;
  invalidAt?: number;
  recordedAt?: number;
  expiredAt?: number;
  scopeId?: string;
  weight?: number;
  description?: string;
  value?: string;
  unit?: string;
  quote?: string;
}

export interface RelationshipSelection {
  rowId: string;
  edgeId: string;
  subjectId: string;
  objectId: string;
  subject: string;
  relationship: string;
  object: string;
  source: string;
  standing: RelationshipStanding;
  row: RelationshipRow;
}

export interface RelationshipActionDescriptor {
  id: string;
  label?: string;
  ariaLabel?: string;
}

export const DEFAULT_RELATIONSHIP_ACTIONS: readonly RelationshipActionDescriptor[] = [
  { id: "inspect" },
  { id: "correct" },
];

export type RelationshipMode = "ready" | "empty" | "loading" | "error";

export interface RelationshipTableContext {
  scopeId?: string | null;
  authorization?: string | null;
}

export interface BuildRelationshipRowsOptions {
  /** Defensive DOM bound; the core projection itself defaults to <=1500 edges. */
  maxRows?: number;
}

export interface RelationshipProjectionPathOptions {
  scopeId?: string | null;
  scopeIds?: readonly string[] | null;
  limit?: number;
  connectedOnly?: boolean;
}

// ---------------------------------------------------------------------------
// Locale strings (en/de; p53-locales owns the wider catalogs, this component
// carries the minimal self-contained table strings and accepts overrides)
// ---------------------------------------------------------------------------

export interface RelationshipTableStrings {
  title: string;
  caption: string;
  help: string;
  scrollLabel: string;
  columns: {
    subject: string;
    relationship: string;
    source: string;
    standing: string;
    dates: string;
    actions: string;
  };
  actions: {
    inspect: string;
    correct: string;
  };
  actionAria: string;
  standings: Record<RelationshipStanding, string>;
  dates: {
    valid: string;
    until: string;
    recorded: string;
    expired: string;
  };
  loading: string;
  empty: string;
  errorStatus: string;
  errorPrefix: string;
  rowsOne: string;
  rowsMany: string;
  statusSelected: string;
  notAvailable: string;
}

export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K];
};

export const RELATIONSHIP_TABLE_STRINGS: Record<RelationshipLocale, RelationshipTableStrings> = {
  en: {
    title: "Relationships",
    caption: "Relationships from the current bounded graph view",
    help: "Use the arrow keys to move through the whole result list; press Enter or Space to select a relationship.",
    scrollLabel: "Scrollable relationship table",
    columns: {
      subject: "Subject",
      relationship: "Relationship",
      source: "Source",
      standing: "Standing",
      dates: "Dates",
      actions: "Actions",
    },
    actions: {
      inspect: "Inspect",
      correct: "Correct",
    },
    actionAria: "{action}: {subject} {relationship} {object}",
    standings: {
      proposed: "Proposed",
      corroborated: "Corroborated",
      accepted: "Accepted",
      contested: "Contested",
      superseded: "Superseded",
      retracted: "Retracted",
      unknown: "Unrecorded",
    },
    dates: {
      valid: "Valid",
      until: "Until",
      recorded: "Recorded",
      expired: "Expired",
    },
    loading: "Loading relationships…",
    empty: "No relationships in the current bounded view.",
    errorStatus: "Relationships unavailable.",
    errorPrefix: "Unable to load relationships: ",
    rowsOne: "{count} relationship",
    rowsMany: "{count} relationships",
    statusSelected: "Selected: {subject} — {relationship} → {object}",
    notAvailable: "—",
  },
  de: {
    title: "Beziehungen",
    caption: "Beziehungen aus der aktuellen begrenzten Graphansicht",
    help: "Mit den Pfeiltasten durchlaufen Sie die gesamte Ergebnisliste; Enter oder Leertaste wählt eine Beziehung aus.",
    scrollLabel: "Scrollbarer Beziehungsbereich",
    columns: {
      subject: "Subjekt",
      relationship: "Beziehung",
      source: "Quelle",
      standing: "Status",
      dates: "Daten",
      actions: "Aktionen",
    },
    actions: {
      inspect: "Prüfen",
      correct: "Korrigieren",
    },
    actionAria: "{action}: {subject} {relationship} {object}",
    standings: {
      proposed: "Vorgeschlagen",
      corroborated: "Bestätigt",
      accepted: "Akzeptiert",
      contested: "Umstritten",
      superseded: "Ersetzt",
      retracted: "Widerrufen",
      unknown: "Nicht erfasst",
    },
    dates: {
      valid: "Gültig",
      until: "Bis",
      recorded: "Erfasst",
      expired: "Abgelaufen",
    },
    loading: "Beziehungen werden geladen…",
    empty: "Keine Beziehungen in der aktuellen begrenzten Ansicht.",
    errorStatus: "Beziehungen nicht verfügbar.",
    errorPrefix: "Beziehungen konnten nicht geladen werden: ",
    rowsOne: "{count} Beziehung",
    rowsMany: "{count} Beziehungen",
    statusSelected: "Ausgewählt: {subject} — {relationship} → {object}",
    notAvailable: "—",
  },
};

export function normalizeRelationshipLocale(locale: unknown): RelationshipLocale {
  return locale === "de" ? "de" : "en";
}

function mergeDefined<T extends object>(base: T, overrides: DeepPartial<T> | undefined): T {
  if (!overrides || typeof overrides !== "object") return base;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) continue;
    const baseValue = (base as Record<string, unknown>)[key];
    if (value && typeof value === "object" && !Array.isArray(value) && baseValue && typeof baseValue === "object") {
      out[key] = mergeDefined(baseValue as Record<string, unknown>, value as Record<string, unknown>);
    } else {
      out[key] = value;
    }
  }
  return out as T;
}

export function getRelationshipTableStrings(
  locale: RelationshipLocale | string = "en",
  overrides?: DeepPartial<RelationshipTableStrings>,
): RelationshipTableStrings {
  const base = RELATIONSHIP_TABLE_STRINGS[normalizeRelationshipLocale(locale)];
  return mergeDefined(base, overrides);
}

export function fillRelationshipTemplate(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{([A-Za-z0-9_]+)\}/gu, (whole, key: string) =>
    Object.prototype.hasOwnProperty.call(values, key) ? String(values[key]) : whole,
  );
}

function relationshipCountText(strings: RelationshipTableStrings, count: number): string {
  const template = count === 1 ? strings.rowsOne : strings.rowsMany;
  return fillRelationshipTemplate(template, { count });
}

// ---------------------------------------------------------------------------
// Pure projection helpers
// ---------------------------------------------------------------------------

function nonEmptyText(value: unknown): string {
  if (value === undefined || value === null) return "";
  const text = String(value);
  return text.trim().length > 0 ? text : "";
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function clampRelationshipLimit(value: unknown): number {
  const numeric = finiteNumber(value);
  if (numeric === undefined) return DEFAULT_RELATIONSHIP_PROJECTION_LIMIT;
  const floored = Math.floor(numeric);
  if (floored < 1) return 1;
  if (floored > MAX_RELATIONSHIP_PROJECTION_LIMIT) return MAX_RELATIONSHIP_PROJECTION_LIMIT;
  return floored;
}

/** Build a bounded `/v1/graph/core` path; never asks for more than 500 nodes. */
export function buildRelationshipProjectionPath(options: RelationshipProjectionPathOptions = {}): string {
  const params: string[] = [];
  const scopeIds = Array.isArray(options.scopeIds)
    ? options.scopeIds.map((entry) => nonEmptyText(entry)).filter((entry) => entry.length > 0)
    : [];
  if (scopeIds.length > 0) {
    params.push(`scopes=${encodeURIComponent(scopeIds.join(","))}`);
  } else {
    const scope = nonEmptyText(options.scopeId);
    params.push(`scope=${encodeURIComponent(scope || "*")}`);
  }
  params.push(`limit=${clampRelationshipLimit(options.limit)}`);
  params.push(`connectedOnly=${options.connectedOnly === false ? "false" : "true"}`);
  return `/v1/graph/core?${params.join("&")}`;
}

export function normalizeRelationshipStanding(value: unknown): RelationshipStanding {
  const normalized = nonEmptyText(value).trim().toLowerCase();
  for (const standing of RELATIONSHIP_STANDINGS) {
    if (standing === normalized) return standing;
  }
  return "unknown";
}

function edgeEndpointId(value: unknown): string {
  if (typeof value === "string") return nonEmptyText(value);
  if (value && typeof value === "object") {
    return nonEmptyText((value as { id?: unknown }).id);
  }
  return "";
}

function edgeSourceLabel(edge: BoundedGraphEdge): string {
  const candidates = [
    edge.sourceLabel,
    edge.sourceRef,
    edge.documentId,
    edge.evidenceId,
    edge.sourceUri,
    edge.document,
    edge.sourceDocument,
  ];
  for (const candidate of candidates) {
    const text = nonEmptyText(candidate);
    if (text.length > 0) return text;
  }
  return "";
}

/** Map the bounded graph projection into deterministic relationship rows. */
export function buildRelationshipRows(
  projection: BoundedGraphProjection | null | undefined,
  options: BuildRelationshipRowsOptions = {},
): RelationshipRow[] {
  if (!projection || typeof projection !== "object") return [];
  const rawNodes = Array.isArray(projection.nodes) ? projection.nodes : undefined;
  const rawEdges = Array.isArray(projection.edges) ? projection.edges : [];
  const nodesProvided = rawNodes !== undefined;
  const nodeMap = new Map<string, BoundedGraphNode>();
  for (const node of rawNodes ?? []) {
    if (!node || typeof node !== "object") continue;
    const id = nonEmptyText(node.id);
    if (!id || nodeMap.has(id)) continue;
    nodeMap.set(id, node);
  }
  const maxRows =
    options.maxRows === undefined
      ? MAX_RELATIONSHIP_ROWS
      : Math.max(1, Math.floor(finiteNumber(options.maxRows) ?? MAX_RELATIONSHIP_ROWS));
  const rows: RelationshipRow[] = [];
  const seenIds = new Set<string>();
  const seenPairs = new Set<string>();

  for (const edge of rawEdges) {
    if (!edge || typeof edge !== "object") continue;
    const sourceId = edgeEndpointId(edge.source);
    const targetId = edgeEndpointId(edge.target);
    if (!sourceId || !targetId || sourceId === targetId) continue;
    let from = nodeMap.get(sourceId);
    let to = nodeMap.get(targetId);
    if (nodesProvided && (!from || !to)) continue;
    if (!from) {
      from = { id: sourceId, name: sourceId };
      nodeMap.set(sourceId, from);
    }
    if (!to) {
      to = { id: targetId, name: targetId };
      nodeMap.set(targetId, to);
    }
    const predicate = nonEmptyText(edge.predicate) || "relation";
    const explicitId = nonEmptyText(edge.id);
    const pairKey =
      sourceId < targetId
        ? `${sourceId}|${targetId}|${predicate}`
        : `${targetId}|${sourceId}|${predicate}`;
    const rowId = explicitId || `${sourceId}|${targetId}|${predicate}`;
    if (seenIds.has(rowId) || seenPairs.has(pairKey)) continue;
    seenIds.add(rowId);
    seenPairs.add(pairKey);

    const subject = nonEmptyText(from.name) || sourceId;
    const object = nonEmptyText(to.name) || targetId;
    const validAt = finiteNumber(edge.validAt);
    const invalidAt = finiteNumber(edge.invalidAt);
    const recordedAt = finiteNumber(edge.recordedAt);
    const expiredAt = finiteNumber(edge.expiredAt);
    const weight = finiteNumber(edge.weight);
    const description = nonEmptyText(edge.description);
    const value = nonEmptyText(edge.value);
    const unit = nonEmptyText(edge.unit);
    const quote = nonEmptyText(edge.quote);
    const scopeId = nonEmptyText(edge.scopeId) || nonEmptyText(from.scopeId) || nonEmptyText(projection.scopeId);
    const row: RelationshipRow = {
      id: rowId,
      edgeId: explicitId || rowId,
      subjectId: sourceId,
      subject,
      ...(nonEmptyText(from.kind) ? { subjectKind: nonEmptyText(from.kind) } : {}),
      relationship: predicate,
      predicate,
      objectId: targetId,
      object,
      ...(nonEmptyText(to.kind) ? { objectKind: nonEmptyText(to.kind) } : {}),
      source: edgeSourceLabel(edge),
      standing: normalizeRelationshipStanding(edge.standing),
      ...(validAt !== undefined ? { validAt } : {}),
      ...(invalidAt !== undefined ? { invalidAt } : {}),
      ...(recordedAt !== undefined ? { recordedAt } : {}),
      ...(expiredAt !== undefined ? { expiredAt } : {}),
      ...(scopeId ? { scopeId } : {}),
      ...(weight !== undefined ? { weight } : {}),
      ...(description ? { description } : {}),
      ...(value ? { value } : {}),
      ...(unit ? { unit } : {}),
      ...(quote ? { quote } : {}),
    };
    rows.push(row);
    if (rows.length >= maxRows) break;
  }
  return rows;
}

export function formatRelationshipDate(value: unknown): string | null {
  const numeric = finiteNumber(value);
  if (numeric === undefined) return null;
  const date = new Date(numeric);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

export interface RelationshipDatePart {
  key: "valid" | "until" | "recorded" | "expired";
  label: string;
  iso: string;
}

export function relationshipDateParts(
  row: RelationshipRow,
  strings: RelationshipTableStrings,
): RelationshipDatePart[] {
  const parts: RelationshipDatePart[] = [];
  const entries: Array<{ key: RelationshipDatePart["key"]; value: number | undefined }> = [
    { key: "valid", value: row.validAt },
    { key: "until", value: row.invalidAt },
    { key: "recorded", value: row.recordedAt },
    { key: "expired", value: row.expiredAt },
  ];
  for (const entry of entries) {
    const iso = formatRelationshipDate(entry.value);
    if (!iso) continue;
    parts.push({ key: entry.key, label: strings.dates[entry.key], iso });
  }
  return parts;
}

export function relationshipActionLabel(
  action: RelationshipActionDescriptor,
  strings: RelationshipTableStrings,
): string {
  if (action.label !== undefined && action.label.trim().length > 0) return action.label;
  const fromStrings = (strings.actions as unknown as Record<string, string>)[action.id];
  return nonEmptyText(fromStrings) || action.id;
}

export function relationshipActionAriaLabel(
  action: RelationshipActionDescriptor,
  row: RelationshipRow,
  strings: RelationshipTableStrings,
): string {
  if (action.ariaLabel !== undefined && action.ariaLabel.trim().length > 0) return action.ariaLabel;
  return fillRelationshipTemplate(strings.actionAria, {
    action: relationshipActionLabel(action, strings),
    subject: row.subject,
    relationship: row.relationship,
    object: row.object,
  });
}

export function relationshipSelectionFromRow(row: RelationshipRow): RelationshipSelection {
  return {
    rowId: row.id,
    edgeId: row.edgeId,
    subjectId: row.subjectId,
    objectId: row.objectId,
    subject: row.subject,
    relationship: row.relationship,
    object: row.object,
    source: row.source,
    standing: row.standing,
    row,
  };
}

// ---------------------------------------------------------------------------
// Component CSS (relative units, visible focus, reduced motion, zoom-safe)
// ---------------------------------------------------------------------------

export const RELATIONSHIP_TABLE_CSS = `
#relationship-table, .p53-relationship-table {
  display: flex; flex-direction: column; gap: 0.5em;
  min-width: 0; max-width: 100%;
  color: inherit; font: inherit;
}
.p53-relationship-table__header { display: flex; flex-direction: column; gap: 0.25em; }
.p53-relationship-table__title { margin: 0; font-size: 1rem; font-weight: 600; }
.p53-relationship-table__help { margin: 0; font-size: 0.8125rem; line-height: 1.5; opacity: 0.85; }
.p53-relationship-table__status { margin: 0; min-height: 1.25em; font-size: 0.8125rem; line-height: 1.4; }
.p53-relationship-table__scroll { max-width: 100%; overflow-x: auto; }
.p53-relationship-table__table { width: 100%; border-collapse: collapse; font-size: 0.875rem; }
.p53-relationship-table__caption { text-align: left; font-size: 0.8125rem; opacity: 0.85; padding: 0.25em 0 0.4em; }
.p53-relationship-table__table th, .p53-relationship-table__table td {
  text-align: left; vertical-align: top; padding: 0.45em 0.55em;
  border-bottom: 0.0625em solid currentColor; overflow-wrap: anywhere;
}
.p53-relationship-table__table th { font-weight: 600; font-size: 0.8125rem; }
.p53-relationship-table__table tbody tr { cursor: pointer; }
.p53-relationship-table__table tbody tr[data-selected="true"] { outline: 0.125em solid currentColor; outline-offset: -0.125em; }
.p53-relationship-table__table tbody tr:focus-visible,
.p53-relationship-table__table tbody tr:focus {
  outline: 0.1875em solid currentColor; outline-offset: -0.1875em;
}
.p53-relationship-table__table button:focus-visible,
.p53-relationship-table__table button:focus,
.p53-relationship-table__scroll:focus-visible,
.p53-relationship-table__scroll:focus {
  outline: 0.1875em solid currentColor; outline-offset: 0.125em;
}
.p53-relationship-table__action {
  font: inherit; font-size: 0.8125rem; padding: 0.25em 0.55em; margin: 0 0.25em 0.25em 0;
  border: 0.0625em solid currentColor; background: transparent; color: inherit; cursor: pointer;
}
.p53-relationship-table__action:hover { text-decoration: underline; }
.p53-relationship-table__standing { font-weight: 600; }
.p53-relationship-table__date { display: block; }
.p53-relationship-table__details, .p53-relationship-table__quote {
  display: block; font-size: 0.8125rem; line-height: 1.45; opacity: 0.9;
}
.p53-relationship-table__empty, .p53-relationship-table__loading, .p53-relationship-table__error {
  margin: 0; padding: 0.6em 0.7em; font-size: 0.875rem; line-height: 1.5;
  border: 0.0625em solid currentColor;
}
.p53-relationship-table__error { font-weight: 600; }
@media (prefers-reduced-motion: reduce) {
  #relationship-table, #relationship-table *, .p53-relationship-table, .p53-relationship-table * {
    animation: none !important; transition: none !important; scroll-behavior: auto !important;
  }
}
`;

function escapeRelationshipHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&#39;");
}

// ---------------------------------------------------------------------------
// Static HTML renderer (safe standalone markup; mirrors the DOM controller)
// ---------------------------------------------------------------------------

export interface RenderRelationshipTableOptions {
  locale?: RelationshipLocale | string;
  strings?: DeepPartial<RelationshipTableStrings>;
  actions?: readonly RelationshipActionDescriptor[];
  selectedRowId?: string | null;
  selectedEntityId?: string | null;
  loading?: boolean;
  message?: string | null;
  error?: string | null;
  includeStyles?: boolean;
  maxRows?: number;
}

function findRelationshipRow(
  rows: readonly RelationshipRow[],
  id: string | null | undefined,
): RelationshipRow | undefined {
  if (!id) return undefined;
  return rows.find((row) => row.id === id || row.edgeId === id);
}

export function relationshipStatusText(
  mode: RelationshipMode,
  rows: readonly RelationshipRow[],
  selectedRow: RelationshipRow | undefined,
  strings: RelationshipTableStrings,
  loadingMessage?: string | null,
): string {
  if (mode === "error") return strings.errorStatus;
  if (mode === "loading") return nonEmptyText(loadingMessage) || strings.loading;
  if (mode === "empty" || rows.length === 0) return strings.empty;
  if (selectedRow) {
    return fillRelationshipTemplate(strings.statusSelected, {
      subject: selectedRow.subject,
      relationship: selectedRow.relationship,
      object: selectedRow.object,
    });
  }
  return relationshipCountText(strings, rows.length);
}

function relationshipValueText(row: RelationshipRow): string {
  if (row.value && row.unit) return `${row.value} ${row.unit}`;
  if (row.value) return row.value;
  if (row.unit) return row.unit;
  return "";
}

function renderRelationshipRowHtml(
  row: RelationshipRow,
  index: number,
  activeRowId: string | null,
  selectedRowId: string | null,
  selectedEntityId: string | null,
  strings: RelationshipTableStrings,
  actions: readonly RelationshipActionDescriptor[],
): string {
  const selected = selectedRowId === row.id;
  const incident = Boolean(
    selectedEntityId && (row.subjectId === selectedEntityId || row.objectId === selectedEntityId),
  );
  const tabindex = activeRowId === row.id ? "0" : "-1";
  const valueText = relationshipValueText(row);
  const dateParts = relationshipDateParts(row, strings);
  const datesHtml = dateParts.length
    ? dateParts
        .map(
          (part) =>
            `<span class="p53-relationship-table__date"><span class="p53-relationship-table__date-label">${escapeRelationshipHtml(part.label)}</span> <time datetime="${escapeRelationshipHtml(part.iso)}">${escapeRelationshipHtml(part.iso)}</time></span>`,
        )
        .join("")
    : escapeRelationshipHtml(strings.notAvailable);
  const relationshipHtml = [
    `<span class="p53-relationship-table__predicate">${escapeRelationshipHtml(row.relationship)}</span>`,
    row.object
      ? ` <span class="p53-relationship-table__arrow" aria-hidden="true">→</span> <span class="p53-relationship-table__object">${escapeRelationshipHtml(row.object)}</span>`
      : "",
    valueText
      ? ` <span class="p53-relationship-table__value">${escapeRelationshipHtml(valueText)}</span>`
      : "",
    row.description
      ? `<span class="p53-relationship-table__details">${escapeRelationshipHtml(row.description)}</span>`
      : "",
    row.quote ? `<span class="p53-relationship-table__quote">${escapeRelationshipHtml(row.quote)}</span>` : "",
  ].join("");
  const actionsHtml = actions
    .map((action) => {
      const label = relationshipActionLabel(action, strings);
      const aria = relationshipActionAriaLabel(action, row, strings);
      return `<button type="button" class="p53-relationship-table__action" data-action="${escapeRelationshipHtml(action.id)}" aria-label="${escapeRelationshipHtml(aria)}">${escapeRelationshipHtml(label)}</button>`;
    })
    .join(" ");
  const attrs = [
    `role="row"`,
    `tabindex="${tabindex}"`,
    `aria-selected="${selected ? "true" : "false"}"`,
    `data-row-id="${escapeRelationshipHtml(row.id)}"`,
    `data-edge-id="${escapeRelationshipHtml(row.edgeId)}"`,
    `data-standing="${escapeRelationshipHtml(row.standing)}"`,
    `data-selected="${selected ? "true" : "false"}"`,
    incident ? `data-incident="true"` : "",
    `data-row-index="${index}"`,
  ]
    .filter((entry) => entry.length > 0)
    .join(" ");
  return `<tr ${attrs}><td role="gridcell">${escapeRelationshipHtml(row.subject)}${
    row.subjectKind
      ? ` <span class="p53-relationship-table__kind">${escapeRelationshipHtml(row.subjectKind)}</span>`
      : ""
  }</td><td role="gridcell">${relationshipHtml}</td><td role="gridcell">${escapeRelationshipHtml(
    row.source || strings.notAvailable,
  )}</td><td role="gridcell"><span class="p53-relationship-table__standing" data-standing="${escapeRelationshipHtml(
    row.standing,
  )}">${escapeRelationshipHtml(strings.standings[row.standing])}</span></td><td role="gridcell">${datesHtml}</td><td role="gridcell">${actionsHtml}</td></tr>`;
}

export function renderRelationshipTableHtml(
  input: BoundedGraphProjection | readonly RelationshipRow[] | null | undefined,
  options: RenderRelationshipTableOptions = {},
): string {
  const locale = normalizeRelationshipLocale(options.locale);
  const strings = getRelationshipTableStrings(locale, options.strings);
  const actions = options.actions && options.actions.length ? options.actions : DEFAULT_RELATIONSHIP_ACTIONS;
  const rows: RelationshipRow[] = Array.isArray(input)
    ? (input as readonly RelationshipRow[]).slice()
    : buildRelationshipRows(input as BoundedGraphProjection | null | undefined, { maxRows: options.maxRows });
  const error = nonEmptyText(options.error);
  const loading = Boolean(options.loading) && !error;
  const mode: RelationshipMode = error ? "error" : loading ? "loading" : rows.length > 0 ? "ready" : "empty";
  const selectedRow = mode === "ready" ? findRelationshipRow(rows, options.selectedRowId) : undefined;
  const selectedRowId = selectedRow ? selectedRow.id : null;
  const activeRowId = selectedRowId ?? (rows[0] ? rows[0].id : null);
  const selectedEntityId = nonEmptyText(options.selectedEntityId) || null;
  const statusText = relationshipStatusText(mode, rows, selectedRow, strings, options.message);
  const styles = options.includeStyles === false
    ? ""
    : `<style id="${RELATIONSHIP_TABLE_STYLE_ID}">${RELATIONSHIP_TABLE_CSS}</style>`;
  const head = `<header class="p53-relationship-table__header"><h3 id="relationship-table-title" class="p53-relationship-table__title">${escapeRelationshipHtml(
    strings.title,
  )}</h3><p id="relationship-table-help" class="p53-relationship-table__help">${escapeRelationshipHtml(
    strings.help,
  )}</p></header>`;
  const status = `<p id="relationship-table-status" class="p53-relationship-table__status" role="status" aria-live="polite" aria-atomic="true">${escapeRelationshipHtml(
    statusText,
  )}</p>`;
  let body = "";
  if (mode === "error") {
    body = `<div id="relationship-table-error" class="p53-relationship-table__error" role="alert">${escapeRelationshipHtml(
      strings.errorPrefix + error,
    )}</div>`;
  } else if (mode === "loading") {
    body = `<p id="relationship-table-loading" class="p53-relationship-table__loading" data-state="loading">${escapeRelationshipHtml(
      nonEmptyText(options.message) || strings.loading,
    )}</p>`;
  } else if (mode === "empty") {
    body = `<p id="relationship-table-empty" class="p53-relationship-table__empty" data-state="empty">${escapeRelationshipHtml(
      strings.empty,
    )}</p>`;
  } else {
    const headerCells = [
      strings.columns.subject,
      strings.columns.relationship,
      strings.columns.source,
      strings.columns.standing,
      strings.columns.dates,
      strings.columns.actions,
    ]
      .map((label) => `<th role="columnheader" scope="col">${escapeRelationshipHtml(label)}</th>`)
      .join("");
    const rowHtml = rows
      .map((row, index) =>
        renderRelationshipRowHtml(
          row,
          index,
          activeRowId,
          selectedRowId,
          selectedEntityId,
          strings,
          actions,
        ),
      )
      .join("");
    body = `<div class="p53-relationship-table__scroll" role="group" aria-label="${escapeRelationshipHtml(
      strings.scrollLabel,
    )}"><table id="relationship-table-grid" class="p53-relationship-table__table" role="grid" aria-labelledby="relationship-table-title" aria-describedby="relationship-table-help" aria-rowcount="${
      rows.length + 1
    }" aria-colcount="6"><caption class="p53-relationship-table__caption">${escapeRelationshipHtml(
      strings.caption,
    )}</caption><thead><tr role="row">${headerCells}</tr></thead><tbody>${rowHtml}</tbody></table></div>`;
  }
  return `<section id="${RELATIONSHIP_TABLE_ID}" class="p53-relationship-table" role="region" aria-labelledby="relationship-table-title" aria-describedby="relationship-table-help" data-locale="${locale}" data-state="${mode}"${
    loading ? ` aria-busy="true"` : ""
  }>${styles}${head}${status}${body}</section>`;
}

// ---------------------------------------------------------------------------
// DOM controller (structural DOM interfaces keep this module testable without
// a browser and avoid a hard dependency on lib.dom during server typecheck)
// ---------------------------------------------------------------------------

export interface P53DomElement {
  id?: string;
  className?: string;
  textContent?: string | null;
  firstChild?: any;
  parentNode?: any;
  classList?: {
    add(...names: string[]): void;
    remove(...names: string[]): void;
    contains?(name: string): boolean;
  };
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  removeAttribute(name: string): void;
  appendChild(child: any): any;
  removeChild(child: any): any;
  replaceChildren?(...nodes: any[]): void;
  addEventListener(type: string, listener: (event: any) => void): void;
  removeEventListener?(type: string, listener: (event: any) => void): void;
  focus?(): void;
}

export interface P53DomDocument {
  createElement(tag: string): any;
  createTextNode?(text: string): any;
  activeElement?: any;
}

export interface RelationshipTableOptions {
  document?: P53DomDocument;
  locale?: RelationshipLocale | string;
  strings?: DeepPartial<RelationshipTableStrings>;
  actions?: readonly RelationshipActionDescriptor[];
  maxRows?: number;
  pageSize?: number;
  context?: RelationshipTableContext;
  selectedRowId?: string | null;
  selectedEntityId?: string | null;
  onSelect?: (selection: RelationshipSelection | null) => void;
  onAction?: (actionId: string, row: RelationshipRow, selection: RelationshipSelection | null) => void;
  onStatus?: (statusText: string, mode: RelationshipMode) => void;
}

export type RelationshipProjectionLoader = (
  context: RelationshipTableContext,
) => Promise<BoundedGraphProjection> | BoundedGraphProjection;

export interface RelationshipTableController {
  readonly host: P53DomElement;
  setContext(context: RelationshipTableContext): boolean;
  getContext(): RelationshipTableContext;
  setProjection(projection: BoundedGraphProjection | null | undefined): RelationshipRow[];
  load(loader: RelationshipProjectionLoader, context?: RelationshipTableContext): Promise<RelationshipRow[] | null>;
  setLoading(message?: string | null): void;
  setError(message: string): void;
  clear(): void;
  select(rowIdOrEdgeId: string | null): RelationshipRow | null;
  syncGraphSelection(selection: { entityId?: string | null; edgeId?: string | null } | null): RelationshipRow | null;
  getSelection(): RelationshipSelection | null;
  getRows(): RelationshipRow[];
  getStatusText(): string;
  focusRow(rowIdOrIndex: string | number): boolean;
  focusSelected(): boolean;
  setLocale(locale: RelationshipLocale | string, overrides?: DeepPartial<RelationshipTableStrings>): void;
  destroy(): void;
}

function normalizeContext(context: RelationshipTableContext | null | undefined): {
  scopeId: string | null;
  authorization: string | null;
} {
  return {
    scopeId: nonEmptyText(context?.scopeId) || null,
    authorization: nonEmptyText(context?.authorization) || null,
  };
}

function contextsEqual(
  left: { scopeId: string | null; authorization: string | null },
  right: { scopeId: string | null; authorization: string | null },
): boolean {
  return left.scopeId === right.scopeId && left.authorization === right.authorization;
}

function clearDomElement(element: P53DomElement): void {
  if (typeof element.replaceChildren === "function") {
    element.replaceChildren();
    return;
  }
  if (typeof element.textContent === "string") {
    element.textContent = "";
    if (!element.firstChild) return;
  }
  while (element.firstChild) element.removeChild(element.firstChild);
}

function createP53Element(
  doc: P53DomDocument,
  tag: string,
  className?: string,
  text?: string,
): P53DomElement {
  const element = doc.createElement(tag) as P53DomElement;
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function addRelationshipTableClass(host: P53DomElement): void {
  const cls = "p53-relationship-table";
  if (host.classList && typeof host.classList.add === "function") {
    host.classList.add(cls);
    return;
  }
  const existing = nonEmptyText(host.className);
  const tokens = existing ? existing.split(/\s+/u) : [];
  if (!tokens.includes(cls)) host.className = [...tokens, cls].join(" ");
}

export function createRelationshipTable(
  host: P53DomElement,
  options: RelationshipTableOptions = {},
): RelationshipTableController {
  if (!host || typeof host.setAttribute !== "function" || typeof host.appendChild !== "function") {
    throw new Error("createRelationshipTable requires a DOM element host");
  }
  const doc =
    options.document ?? (globalThis as unknown as { document?: P53DomDocument }).document;
  if (!doc || typeof doc.createElement !== "function") {
    throw new Error("createRelationshipTable requires a DOM document");
  }
  const locale = normalizeRelationshipLocale(options.locale);
  let strings = getRelationshipTableStrings(locale, options.strings);
  const actions = options.actions && options.actions.length ? options.actions : DEFAULT_RELATIONSHIP_ACTIONS;
  const pageSizeRaw = finiteNumber(options.pageSize);
  const pageSize =
    pageSizeRaw === undefined ? 10 : Math.min(100, Math.max(1, Math.floor(pageSizeRaw)));

  const state = {
    doc,
    locale,
    mode: "empty" as RelationshipMode,
    rows: [] as RelationshipRow[],
    error: null as string | null,
    loadingMessage: null as string | null,
    selectedRowId: null as string | null,
    focusedRowId: null as string | null,
    selectedEntityId: null as string | null,
    context: normalizeContext(options.context),
    generation: 0,
    requestSeq: 0,
    destroyed: false,
    rowElements: new Map<string, P53DomElement>(),
    statusElement: null as P53DomElement | null,
  };
  if (options.selectedRowId) state.selectedRowId = nonEmptyText(options.selectedRowId) || null;
  if (options.selectedEntityId) state.selectedEntityId = nonEmptyText(options.selectedEntityId) || null;

  function findRow(id: string | null | undefined): RelationshipRow | undefined {
    return findRelationshipRow(state.rows, id);
  }

  function pickActiveRowId(): string | null {
    if (state.focusedRowId && findRow(state.focusedRowId)) return state.focusedRowId;
    if (state.selectedRowId && findRow(state.selectedRowId)) return state.selectedRowId;
    return state.rows[0] ? state.rows[0].id : null;
  }

  function statusText(): string {
    const selected = state.mode === "ready" ? findRow(state.selectedRowId) : undefined;
    return relationshipStatusText(
      state.mode,
      state.rows,
      selected,
      strings,
      state.loadingMessage,
    );
  }

  function emitStatus(): void {
    if (state.destroyed || !options.onStatus) return;
    options.onStatus(statusText(), state.mode);
  }

  function updateRovingTabindex(): void {
    const activeId = pickActiveRowId();
    for (const [id, element] of state.rowElements) {
      element.setAttribute("tabindex", id === activeId ? "0" : "-1");
    }
  }

  function updateSelectionDom(): void {
    for (const [id, element] of state.rowElements) {
      const row = findRow(id);
      const selected = state.selectedRowId === id;
      element.setAttribute("aria-selected", selected ? "true" : "false");
      element.setAttribute("data-selected", selected ? "true" : "false");
      const incident = Boolean(
        row &&
          state.selectedEntityId &&
          (row.subjectId === state.selectedEntityId || row.objectId === state.selectedEntityId),
      );
      if (incident) element.setAttribute("data-incident", "true");
      else element.removeAttribute("data-incident");
    }
    if (state.statusElement) state.statusElement.textContent = statusText();
    updateRovingTabindex();
    emitStatus();
  }

  function appendText(parent: P53DomElement, text: string): void {
    if (typeof state.doc.createTextNode === "function") {
      parent.appendChild(state.doc.createTextNode(text));
      return;
    }
    parent.appendChild(createP53Element(state.doc, "span", undefined, text));
  }

  function moveFocusToRow(index: number): boolean {
    if (index < 0 || index >= state.rows.length) return false;
    const row = state.rows[index];
    if (!row) return false;
    state.focusedRowId = row.id;
    updateRovingTabindex();
    const element = state.rowElements.get(row.id);
    if (element && typeof element.focus === "function") element.focus();
    return true;
  }

  function handleNavigationKey(event: any, fromIndex: number): boolean {
    const key = event && typeof event.key === "string" ? event.key : "";
    if (!key) return false;
    let targetIndex = fromIndex;
    if (key === "ArrowDown") targetIndex = Math.min(state.rows.length - 1, fromIndex + 1);
    else if (key === "ArrowUp") targetIndex = Math.max(0, fromIndex - 1);
    else if (key === "Home") targetIndex = 0;
    else if (key === "End") targetIndex = state.rows.length - 1;
    else if (key === "PageDown") targetIndex = Math.min(state.rows.length - 1, fromIndex + pageSize);
    else if (key === "PageUp") targetIndex = Math.max(0, fromIndex - pageSize);
    else return false;
    if (event && typeof event.preventDefault === "function") event.preventDefault();
    moveFocusToRow(Math.max(0, Math.min(state.rows.length - 1, targetIndex)));
    return true;
  }

  function selectRowInternal(rowId: string | null, emit: boolean): RelationshipRow | null {
    const row = findRow(rowId);
    const nextId = row ? row.id : null;
    const changed = nextId !== state.selectedRowId;
    state.selectedRowId = nextId;
    updateSelectionDom();
    if (emit && changed && options.onSelect) {
      options.onSelect(row ? relationshipSelectionFromRow(row) : null);
    }
    return row ?? null;
  }

  function createActionButton(row: RelationshipRow, index: number, action: RelationshipActionDescriptor): P53DomElement {
    const button = createP53Element(state.doc, "button", "p53-relationship-table__action");
    button.setAttribute("type", "button");
    button.setAttribute("data-action", action.id);
    button.setAttribute("aria-label", relationshipActionAriaLabel(action, row, strings));
    button.textContent = relationshipActionLabel(action, strings);
    const onClick = (event: any): void => {
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
      if (state.selectedRowId !== row.id) selectRowInternal(row.id, true);
      const current = findRow(row.id) ?? row;
      if (options.onAction) {
        options.onAction(
          action.id,
          current,
          state.selectedRowId === current.id ? relationshipSelectionFromRow(current) : null,
        );
      }
    };
    button.addEventListener("click", onClick);
    button.addEventListener("keydown", (event: any) => {
      handleNavigationKey(event, index);
    });
    return button;
  }

  function createRowElement(row: RelationshipRow, index: number): P53DomElement {
    const rowEl = createP53Element(state.doc, "tr", "p53-relationship-table__row");
    const selected = state.selectedRowId === row.id;
    const incident = Boolean(
      state.selectedEntityId &&
        (row.subjectId === state.selectedEntityId || row.objectId === state.selectedEntityId),
    );
    const activeRowId = pickActiveRowId();
    rowEl.setAttribute("role", "row");
    rowEl.setAttribute("tabindex", activeRowId === row.id ? "0" : "-1");
    rowEl.setAttribute("aria-selected", selected ? "true" : "false");
    rowEl.setAttribute("data-row-id", row.id);
    rowEl.setAttribute("data-edge-id", row.edgeId);
    rowEl.setAttribute("data-standing", row.standing);
    rowEl.setAttribute("data-selected", selected ? "true" : "false");
    rowEl.setAttribute("data-row-index", String(index));
    if (incident) rowEl.setAttribute("data-incident", "true");

    const subjectCell = createP53Element(state.doc, "td");
    subjectCell.setAttribute("role", "gridcell");
    subjectCell.textContent = row.subject;
    if (row.subjectKind) {
      const kind = createP53Element(state.doc, "span", "p53-relationship-table__kind", ` ${row.subjectKind}`);
      subjectCell.appendChild(kind);
    }
    rowEl.appendChild(subjectCell);

    const relationshipCell = createP53Element(state.doc, "td");
    relationshipCell.setAttribute("role", "gridcell");
    relationshipCell.appendChild(
      createP53Element(state.doc, "span", "p53-relationship-table__predicate", row.relationship),
    );
    if (row.object) {
      appendText(relationshipCell, " ");
      const arrow = createP53Element(state.doc, "span", "p53-relationship-table__arrow", "→");
      arrow.setAttribute("aria-hidden", "true");
      relationshipCell.appendChild(arrow);
      appendText(relationshipCell, " ");
      relationshipCell.appendChild(
        createP53Element(state.doc, "span", "p53-relationship-table__object", row.object),
      );
    }
    const valueText = relationshipValueText(row);
    if (valueText) {
      appendText(relationshipCell, " ");
      relationshipCell.appendChild(
        createP53Element(state.doc, "span", "p53-relationship-table__value", valueText),
      );
    }
    if (row.description) {
      relationshipCell.appendChild(
        createP53Element(state.doc, "span", "p53-relationship-table__details", row.description),
      );
    }
    if (row.quote) {
      relationshipCell.appendChild(
        createP53Element(state.doc, "span", "p53-relationship-table__quote", row.quote),
      );
    }
    rowEl.appendChild(relationshipCell);

    const sourceCell = createP53Element(state.doc, "td", undefined, row.source || strings.notAvailable);
    sourceCell.setAttribute("role", "gridcell");
    rowEl.appendChild(sourceCell);

    const standingCell = createP53Element(state.doc, "td");
    standingCell.setAttribute("role", "gridcell");
    const standing = createP53Element(
      state.doc,
      "span",
      "p53-relationship-table__standing",
      strings.standings[row.standing],
    );
    standing.setAttribute("data-standing", row.standing);
    standingCell.appendChild(standing);
    rowEl.appendChild(standingCell);

    const datesCell = createP53Element(state.doc, "td");
    datesCell.setAttribute("role", "gridcell");
    const dateParts = relationshipDateParts(row, strings);
    if (dateParts.length === 0) {
      datesCell.textContent = strings.notAvailable;
    } else {
      for (const part of dateParts) {
        const wrapper = createP53Element(state.doc, "span", "p53-relationship-table__date");
        wrapper.appendChild(
          createP53Element(state.doc, "span", "p53-relationship-table__date-label", part.label),
        );
        appendText(wrapper, " ");
        const time = createP53Element(state.doc, "time", undefined, part.iso);
        time.setAttribute("datetime", part.iso);
        wrapper.appendChild(time);
        datesCell.appendChild(wrapper);
      }
    }
    rowEl.appendChild(datesCell);

    const actionsCell = createP53Element(state.doc, "td");
    actionsCell.setAttribute("role", "gridcell");
    actions.forEach((action, actionIndex) => {
      if (actionIndex > 0) appendText(actionsCell, " ");
      actionsCell.appendChild(createActionButton(row, index, action));
    });
    rowEl.appendChild(actionsCell);

    rowEl.addEventListener("click", (event: any) => {
      const target = event ? event.target : null;
      if (target && typeof target.getAttribute === "function" && target.getAttribute("data-action") !== null) {
        return;
      }
      state.focusedRowId = row.id;
      updateRovingTabindex();
      if (typeof rowEl.focus === "function") rowEl.focus();
      selectRowInternal(row.id, true);
    });
    rowEl.addEventListener("keydown", (event: any) => {
      if (handleNavigationKey(event, index)) return;
      const key = event && typeof event.key === "string" ? event.key : "";
      if (key !== "Enter" && key !== " " && key !== "Spacebar") return;
      const target = event ? event.target : null;
      if (target && typeof target.getAttribute === "function" && target.getAttribute("data-action") !== null) {
        return;
      }
      if (event && typeof event.preventDefault === "function") event.preventDefault();
      selectRowInternal(row.id, true);
    });
    rowEl.addEventListener("focus", () => {
      if (state.focusedRowId !== row.id) {
        state.focusedRowId = row.id;
        updateRovingTabindex();
      }
    });
    return rowEl;
  }

  function render(): void {
    if (state.destroyed) return;
    let hadTableFocus = false;
    const active = state.doc.activeElement;
    if (active) {
      for (const element of state.rowElements.values()) {
        if (element === active) {
          hadTableFocus = true;
          break;
        }
      }
    }
    clearDomElement(host);
    state.rowElements = new Map<string, P53DomElement>();
    state.statusElement = null;
    if (!nonEmptyText(host.id)) host.setAttribute("id", RELATIONSHIP_TABLE_ID);
    addRelationshipTableClass(host);
    host.setAttribute("role", "region");
    host.setAttribute("aria-labelledby", "relationship-table-title");
    host.setAttribute("aria-describedby", "relationship-table-help");
    host.setAttribute("data-locale", state.locale);
    host.setAttribute("data-state", state.mode);
    if (state.mode === "loading") host.setAttribute("aria-busy", "true");
    else host.removeAttribute("aria-busy");

    const style = createP53Element(state.doc, "style", undefined, RELATIONSHIP_TABLE_CSS);
    style.setAttribute("id", RELATIONSHIP_TABLE_STYLE_ID);
    host.appendChild(style);

    const header = createP53Element(state.doc, "header", "p53-relationship-table__header");
    const title = createP53Element(
      state.doc,
      "h3",
      "p53-relationship-table__title",
      strings.title,
    );
    title.setAttribute("id", "relationship-table-title");
    header.appendChild(title);
    const help = createP53Element(state.doc, "p", "p53-relationship-table__help", strings.help);
    help.setAttribute("id", "relationship-table-help");
    header.appendChild(help);
    host.appendChild(header);

    const status = createP53Element(
      state.doc,
      "p",
      "p53-relationship-table__status",
      relationshipStatusText(
        state.mode,
        state.rows,
        state.mode === "ready" ? findRow(state.selectedRowId) : undefined,
        strings,
        state.loadingMessage,
      ),
    );
    status.setAttribute("id", "relationship-table-status");
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    status.setAttribute("aria-atomic", "true");
    state.statusElement = status;
    host.appendChild(status);

    if (state.mode === "error") {
      const errorBox = createP53Element(
        state.doc,
        "div",
        "p53-relationship-table__error",
        strings.errorPrefix + (state.error || ""),
      );
      errorBox.setAttribute("id", "relationship-table-error");
      errorBox.setAttribute("role", "alert");
      host.appendChild(errorBox);
    } else if (state.mode === "loading") {
      const loadingBox = createP53Element(
        state.doc,
        "p",
        "p53-relationship-table__loading",
        nonEmptyText(state.loadingMessage) || strings.loading,
      );
      loadingBox.setAttribute("id", "relationship-table-loading");
      loadingBox.setAttribute("data-state", "loading");
      host.appendChild(loadingBox);
    } else if (state.mode === "empty" || state.rows.length === 0) {
      state.mode = "empty";
      const emptyBox = createP53Element(
        state.doc,
        "p",
        "p53-relationship-table__empty",
        strings.empty,
      );
      emptyBox.setAttribute("id", "relationship-table-empty");
      emptyBox.setAttribute("data-state", "empty");
      host.appendChild(emptyBox);
    } else {
      const scroll = createP53Element(state.doc, "div", "p53-relationship-table__scroll");
      scroll.setAttribute("role", "group");
      scroll.setAttribute("aria-label", strings.scrollLabel);
      const table = createP53Element(state.doc, "table", "p53-relationship-table__table");
      table.setAttribute("id", "relationship-table-grid");
      table.setAttribute("role", "grid");
      table.setAttribute("aria-labelledby", "relationship-table-title");
      table.setAttribute("aria-describedby", "relationship-table-help");
      table.setAttribute("aria-rowcount", String(state.rows.length + 1));
      table.setAttribute("aria-colcount", "6");
      const caption = createP53Element(
        state.doc,
        "caption",
        "p53-relationship-table__caption",
        strings.caption,
      );
      table.appendChild(caption);
      const thead = createP53Element(state.doc, "thead");
      const headRow = createP53Element(state.doc, "tr");
      headRow.setAttribute("role", "row");
      for (const label of [
        strings.columns.subject,
        strings.columns.relationship,
        strings.columns.source,
        strings.columns.standing,
        strings.columns.dates,
        strings.columns.actions,
      ]) {
        const th = createP53Element(state.doc, "th", undefined, label);
        th.setAttribute("role", "columnheader");
        th.setAttribute("scope", "col");
        headRow.appendChild(th);
      }
      thead.appendChild(headRow);
      table.appendChild(thead);
      const tbody = createP53Element(state.doc, "tbody");
      state.rows.forEach((row, index) => {
        const rowEl = createRowElement(row, index);
        state.rowElements.set(row.id, rowEl);
        tbody.appendChild(rowEl);
      });
      table.appendChild(tbody);
      scroll.appendChild(table);
      host.appendChild(scroll);
      updateRovingTabindex();
    }
    if (hadTableFocus) {
      const activeId = pickActiveRowId();
      const target = activeId ? state.rowElements.get(activeId) : null;
      if (target && typeof target.focus === "function") target.focus();
    }
    emitStatus();
  }

  function resetToEmpty(): void {
    state.rows = [];
    state.error = null;
    state.loadingMessage = null;
    state.selectedRowId = null;
    state.focusedRowId = null;
    state.selectedEntityId = null;
    state.mode = "empty";
  }

  function setProjection(projection: BoundedGraphProjection | null | undefined): RelationshipRow[] {
    if (state.destroyed) return [];
    state.requestSeq += 1;
    const rows = buildRelationshipRows(projection, { maxRows: options.maxRows });
    state.rows = rows;
    state.error = null;
    state.loadingMessage = null;
    state.mode = rows.length > 0 ? "ready" : "empty";
    if (state.selectedRowId && !findRow(state.selectedRowId)) state.selectedRowId = null;
    if (state.focusedRowId && !findRow(state.focusedRowId)) state.focusedRowId = null;
    render();
    return rows.slice();
  }

  async function load(
    loader: RelationshipProjectionLoader,
    context?: RelationshipTableContext,
  ): Promise<RelationshipRow[] | null> {
    if (state.destroyed) return null;
    if (context !== undefined) setContext(context);
    const seq = ++state.requestSeq;
    const gen = state.generation;
    const captured = { ...state.context };
    state.rows = [];
    state.selectedRowId = null;
    state.focusedRowId = null;
    state.error = null;
    state.loadingMessage = null;
    state.mode = "loading";
    render();
    try {
      const projection = await Promise.resolve().then(() => loader({ ...captured }));
      if (
        state.destroyed ||
        seq !== state.requestSeq ||
        gen !== state.generation ||
        !contextsEqual(state.context, captured)
      ) {
        return null;
      }
      const rows = buildRelationshipRows(projection, { maxRows: options.maxRows });
      state.rows = rows;
      state.error = null;
      state.loadingMessage = null;
      state.mode = rows.length > 0 ? "ready" : "empty";
      if (state.selectedRowId && !findRow(state.selectedRowId)) state.selectedRowId = null;
      if (state.focusedRowId && !findRow(state.focusedRowId)) state.focusedRowId = null;
      render();
      return rows.slice();
    } catch (error) {
      if (
        state.destroyed ||
        seq !== state.requestSeq ||
        gen !== state.generation ||
        !contextsEqual(state.context, captured)
      ) {
        return null;
      }
      state.rows = [];
      state.selectedRowId = null;
      state.focusedRowId = null;
      state.loadingMessage = null;
      state.mode = "error";
      state.error = error instanceof Error ? error.message : String(error ?? "unknown error");
      render();
      return null;
    }
  }

  function setLoading(message?: string | null): void {
    if (state.destroyed) return;
    state.requestSeq += 1;
    state.rows = [];
    state.selectedRowId = null;
    state.focusedRowId = null;
    state.error = null;
    state.loadingMessage = nonEmptyText(message) || null;
    state.mode = "loading";
    render();
  }

  function setError(message: string): void {
    if (state.destroyed) return;
    state.requestSeq += 1;
    state.rows = [];
    state.selectedRowId = null;
    state.focusedRowId = null;
    state.loadingMessage = null;
    state.mode = "error";
    state.error = nonEmptyText(message) || "unknown error";
    render();
  }

  function clear(): void {
    if (state.destroyed) return;
    state.generation += 1;
    state.requestSeq += 1;
    resetToEmpty();
    render();
  }

  function setContext(context: RelationshipTableContext): boolean {
    if (state.destroyed) return false;
    const next = normalizeContext(context);
    if (contextsEqual(state.context, next)) return false;
    state.context = next;
    state.generation += 1;
    state.requestSeq += 1;
    resetToEmpty();
    render();
    return true;
  }

  function select(rowIdOrEdgeId: string | null): RelationshipRow | null {
    if (state.destroyed) return null;
    return selectRowInternal(rowIdOrEdgeId, true);
  }

  function syncGraphSelection(
    selection: { entityId?: string | null; edgeId?: string | null } | null,
  ): RelationshipRow | null {
    if (state.destroyed) return null;
    const entityId = nonEmptyText(selection?.entityId) || null;
    const edgeId = nonEmptyText(selection?.edgeId) || null;
    state.selectedEntityId = entityId;
    let row: RelationshipRow | undefined;
    if (edgeId) row = state.rows.find((entry) => entry.id === edgeId || entry.edgeId === edgeId);
    if (!row && entityId) {
      row = state.rows.find((entry) => entry.subjectId === entityId || entry.objectId === entityId);
    }
    if (!entityId && !edgeId) row = undefined;
    state.selectedRowId = row ? row.id : null;
    updateSelectionDom();
    return row ?? null;
  }

  function getSelection(): RelationshipSelection | null {
    const row = findRow(state.selectedRowId);
    return row ? relationshipSelectionFromRow(row) : null;
  }

  function getRows(): RelationshipRow[] {
    return state.rows.slice();
  }

  function getStatusText(): string {
    return statusText();
  }

  function focusRow(rowIdOrIndex: string | number): boolean {
    if (state.destroyed || state.rows.length === 0) return false;
    let index = -1;
    if (typeof rowIdOrIndex === "number") {
      index = Math.floor(rowIdOrIndex);
    } else {
      const row = findRow(rowIdOrIndex);
      if (row) index = state.rows.findIndex((entry) => entry.id === row.id);
    }
    return moveFocusToRow(index);
  }

  function focusSelected(): boolean {
    if (state.destroyed || state.rows.length === 0) return false;
    const selected = findRow(state.selectedRowId);
    const index = selected ? state.rows.findIndex((entry) => entry.id === selected.id) : 0;
    return moveFocusToRow(index);
  }

  function setLocale(
    nextLocale: RelationshipLocale | string,
    overrides?: DeepPartial<RelationshipTableStrings>,
  ): void {
    if (state.destroyed) return;
    state.locale = normalizeRelationshipLocale(nextLocale);
    strings = getRelationshipTableStrings(state.locale, overrides);
    render();
  }

  function destroy(): void {
    if (state.destroyed) return;
    state.destroyed = true;
    state.generation += 1;
    state.requestSeq += 1;
    state.rowElements.clear();
    state.statusElement = null;
    clearDomElement(host);
  }

  render();

  return {
    host,
    setContext,
    getContext: () => ({ ...state.context }),
    setProjection,
    load,
    setLoading,
    setError,
    clear,
    select,
    syncGraphSelection,
    getSelection,
    getRows,
    getStatusText,
    focusRow,
    focusSelected,
    setLocale,
    destroy,
  };
}
