/**
 * Wave 71 — plain-language, keyboard/ARIA-accessible subject-review and
 * model-consent panels for the Inspector.
 *
 * Three pure HTML fragment renderers share one complete English/German
 * dictionary:
 *  - `renderSubjectKnowledgeView()` — what is known about a person or subject;
 *  - `renderModelConsentPanel()` — explicit Grant / Keep local / Withdraw
 *    controls with current status, data sent, storage, cost and undo;
 *  - `renderDeletionScopeNotice()` — local deletion plus an explicit warning
 *    that offline replicas and backups may still hold a copy.
 *
 * Visible labels stay plain-language; technical identifiers live inside a
 * collapsible `<details>` block. Every dynamic value is HTML-escaped and every
 * ARIA reference points at an id present in the fragment (WCAG 2.2 AA semantic
 * landmarks, heading hierarchy, live status regions and native controls).
 *
 * The module is display-only and pure: no environment variables, storage,
 * network or writes.
 */

export const P71_LOCALES = ["en", "de"] as const;
export type P71Locale = (typeof P71_LOCALES)[number];
export type P71MessageParams = Readonly<Record<string, string | number>>;

export const P71_EN_MESSAGES = {
  "common.details": "Technical details",
  "common.none": "None",
  "common.notSpecified": "Not specified",

  "subject.title": "What is known about you",
  "subject.intro":
    "A plain-language view of the information stored about this subject. Nothing is shared unless you choose to share it.",
  "subject.subjectLabel": "Person or topic",
  "subject.subjectFallback": "This subject",
  "subject.scopeLabel": "Area",
  "subject.countOne": "1 entry",
  "subject.countMany": "{count} entries",
  "subject.empty": "No information is currently stored about this subject.",
  "subject.listLabel": "Stored entries",
  "subject.itemFallback": "Untitled entry",
  "subject.statusLabel": "Status",
  "subject.status.confirmed": "Confirmed",
  "subject.status.needs_review": "Needs review",
  "subject.status.removed": "Removed",
  "subject.status.uncertain": "Uncertain",
  "subject.status.unknown": "Status unknown",
  "subject.updated": "Last updated {date}",
  "subject.source": "Source: {source}",
  "subject.technical.entryId": "Entry ID",
  "subject.technical.hash": "Fingerprint",
  "subject.technical.bucket": "Storage bucket",
  "subject.technical.scopeId": "Scope ID",
  "subject.technical.recordId": "Record ID",

  "consent.title": "Model consent",
  "consent.intro":
    "Choose whether this optional model may process your information. Nothing leaves this device until you choose Grant.",
  "consent.modelLabel": "Model",
  "consent.modelFallback": "Optional model",
  "consent.statusLabel": "Current choice",
  "consent.status.pending": "Waiting for your choice",
  "consent.status.granted": "Granted",
  "consent.status.local_only": "Kept local",
  "consent.status.withdrawn": "Withdrawn",
  "consent.status.unknown": "Choice unknown",
  "consent.legend": "Choose how this model may use your information",
  "consent.hint":
    "Grant allows external processing. Keep local sends nothing. Withdraw stops future external processing.",
  "consent.grant": "Grant",
  "consent.keepLocal": "Keep local",
  "consent.withdraw": "Withdraw",
  "consent.grantAria": "Grant consent for external processing with {model}",
  "consent.keepLocalAria": "Keep information local for {model}",
  "consent.withdrawAria": "Withdraw consent for external processing with {model}",
  "consent.dataSent": "Data sent",
  "consent.dataSentNone": "Nothing is sent",
  "consent.storage": "Storage",
  "consent.cost": "Cost",
  "consent.undo": "How to undo",
  "consent.technical.modelId": "Model ID",
  "consent.technical.provider": "Provider",
  "consent.technical.endpoint": "Endpoint",
  "consent.technical.consentId": "Consent ID",

  "deletion.title": "What deletion covers",
  "deletion.intro": "Deletion applies to the local Cortex copy described here.",
  "deletion.localHeading": "This device",
  "deletion.localStatusLabel": "Local copy",
  "deletion.localDeleted": "Your information was deleted from this local copy.",
  "deletion.localPending": "Deletion from this local copy is still pending.",
  "deletion.localRequested": "Deletion from this local copy has been requested.",
  "deletion.localUnknown": "The state of this local copy is unknown.",
  "deletion.offlineHeading": "Offline replicas and backups",
  "deletion.offlineNotice":
    "Offline replicas and backups may still contain a copy. Deletion here does not reach them until they reconnect, synchronise or are restored; they must be deleted separately.",
  "deletion.noProof":
    "Cortex cannot prove erasure on an offline replica or backup that has not been connected.",
  "deletion.replicasLabel": "Offline replicas",
  "deletion.backupsLabel": "Offline backups",
  "deletion.count": "{count}",
  "deletion.countUnknown": "Number unknown",
  "deletion.knownCopiesHeading": "Known offline copies",
  "deletion.localOnlyBadge": "Local only",
  "deletion.technical.scopeId": "Scope ID",
  "deletion.technical.requestId": "Request ID",
  "deletion.technical.certificateId": "Certificate ID",
} as const;

export type P71MessageKey = keyof typeof P71_EN_MESSAGES;

export const P71_DE_MESSAGES: Record<P71MessageKey, string> = {
  "common.details": "Technische Details",
  "common.none": "Keine",
  "common.notSpecified": "Nicht angegeben",

  "subject.title": "Was über Sie bekannt ist",
  "subject.intro":
    "Eine verständliche Übersicht der gespeicherten Angaben zu dieser Person. Nichts wird geteilt, solange Sie es nicht ausdrücklich erlauben.",
  "subject.subjectLabel": "Person oder Thema",
  "subject.subjectFallback": "Diese Person",
  "subject.scopeLabel": "Bereich",
  "subject.countOne": "1 Eintrag",
  "subject.countMany": "{count} Einträge",
  "subject.empty": "Derzeit sind keine Angaben zu dieser Person gespeichert.",
  "subject.listLabel": "Gespeicherte Einträge",
  "subject.itemFallback": "Eintrag ohne Titel",
  "subject.statusLabel": "Zustand",
  "subject.status.confirmed": "Bestätigt",
  "subject.status.needs_review": "Prüfung nötig",
  "subject.status.removed": "Entfernt",
  "subject.status.uncertain": "Unklar",
  "subject.status.unknown": "Zustand unbekannt",
  "subject.updated": "Zuletzt aktualisiert am {date}",
  "subject.source": "Quelle: {source}",
  "subject.technical.entryId": "Eintrags-ID",
  "subject.technical.hash": "Fingerabdruck",
  "subject.technical.bucket": "Speicherbereich",
  "subject.technical.scopeId": "Bereichs-ID",
  "subject.technical.recordId": "Datensatz-ID",

  "consent.title": "Zustimmung für Modelle",
  "consent.intro":
    "Wählen Sie, ob dieses optionale Modell Ihre Angaben verarbeiten darf. Nichts verlässt dieses Gerät, bis Sie „Erlauben“ wählen.",
  "consent.modelLabel": "Modell",
  "consent.modelFallback": "Optionales Modell",
  "consent.statusLabel": "Aktuelle Auswahl",
  "consent.status.pending": "Wartet auf Ihre Auswahl",
  "consent.status.granted": "Erteilt",
  "consent.status.local_only": "Lokal geblieben",
  "consent.status.withdrawn": "Widerrufen",
  "consent.status.unknown": "Auswahl unbekannt",
  "consent.legend": "Wählen Sie, wie dieses Modell Ihre Angaben nutzen darf",
  "consent.hint":
    "Erlauben erlaubt die externe Verarbeitung. Nur lokal sendet nichts. Widerrufen beendet die künftige externe Verarbeitung.",
  "consent.grant": "Erlauben",
  "consent.keepLocal": "Nur lokal",
  "consent.withdraw": "Widerrufen",
  "consent.grantAria": "Externe Verarbeitung mit {model} erlauben",
  "consent.keepLocalAria": "Angaben für {model} lokal halten",
  "consent.withdrawAria": "Zustimmung für die externe Verarbeitung mit {model} widerrufen",
  "consent.dataSent": "Gesendete Daten",
  "consent.dataSentNone": "Nichts wird gesendet",
  "consent.storage": "Speicherung",
  "consent.cost": "Kosten",
  "consent.undo": "So machen Sie es rückgängig",
  "consent.technical.modelId": "Modell-ID",
  "consent.technical.provider": "Anbieter",
  "consent.technical.endpoint": "Endpunkt",
  "consent.technical.consentId": "Zustimmungs-ID",

  "deletion.title": "Was eine Löschung umfasst",
  "deletion.intro": "Die Löschung gilt für die hier beschriebene lokale Cortex-Kopie.",
  "deletion.localHeading": "Dieses Gerät",
  "deletion.localStatusLabel": "Lokale Kopie",
  "deletion.localDeleted": "Ihre Angaben wurden aus dieser lokalen Kopie gelöscht.",
  "deletion.localPending": "Die Löschung aus dieser lokalen Kopie steht noch aus.",
  "deletion.localRequested": "Die Löschung aus dieser lokalen Kopie wurde angefordert.",
  "deletion.localUnknown": "Der Stand der lokalen Kopie ist unbekannt.",
  "deletion.offlineHeading": "Offline-Replikate und Sicherungen",
  "deletion.offlineNotice":
    "Offline-Replikate und Sicherungen können noch eine Kopie enthalten. Die Löschung hier erreicht sie erst, wenn sie sich wieder verbinden, abgleichen oder wiederhergestellt werden; sie müssen separat gelöscht werden.",
  "deletion.noProof":
    "Cortex kann die Löschung auf einem Offline-Replikat oder einer Sicherung nicht nachweisen, solange es nicht verbunden war.",
  "deletion.replicasLabel": "Offline-Replikate",
  "deletion.backupsLabel": "Offline-Sicherungen",
  "deletion.count": "{count}",
  "deletion.countUnknown": "Anzahl unbekannt",
  "deletion.knownCopiesHeading": "Bekannte Offline-Kopien",
  "deletion.localOnlyBadge": "Nur lokal",
  "deletion.technical.scopeId": "Bereichs-ID",
  "deletion.technical.requestId": "Löschvorgangs-ID",
  "deletion.technical.certificateId": "Zertifikats-ID",
};

export const P71_MESSAGES: Record<P71Locale, Record<P71MessageKey, string>> = {
  en: P71_EN_MESSAGES,
  de: P71_DE_MESSAGES,
};

export type P71TechnicalValue = string | number | boolean | null | undefined;
export type P71TechnicalFields = Readonly<Record<string, P71TechnicalValue>>;

const P71_HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
  "`": "&#96;",
};

/** Escape a value for HTML text and double-quoted attribute contexts. */
export function escapeP71Html(value: unknown): string {
  return String(value ?? "").replace(/[&<>"'`]/gu, (char) => P71_HTML_ESCAPES[char] ?? char);
}

export function normalizeP71Locale(value: unknown): P71Locale {
  if (typeof value === "string") {
    const lower = value.trim().toLowerCase();
    if (lower === "de" || lower.startsWith("de-") || lower.startsWith("de_")) return "de";
  }
  return "en";
}

export function p71Message(
  locale: unknown,
  key: P71MessageKey,
  params: P71MessageParams = {},
): string {
  const resolved = normalizeP71Locale(locale);
  const template = P71_MESSAGES[resolved][key];
  return template.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/gu, (whole, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : whole,
  );
}

function safeDomPrefix(value: unknown, fallback: string): string {
  const raw = typeof value === "string" ? value.trim() : "";
  const cleaned = raw.replace(/[^A-Za-z0-9_-]+/gu, "-").replace(/^-+|-+$/gu, "");
  return cleaned.length > 0 ? cleaned : fallback;
}

function textOr(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim().length > 0 ? value : fallback;
}

const TECHNICAL_LABEL_KEYS: Record<string, P71MessageKey> = {
  entryId: "subject.technical.entryId",
  id: "subject.technical.entryId",
  hash: "subject.technical.hash",
  fingerprint: "subject.technical.hash",
  bucket: "subject.technical.bucket",
  scopeId: "subject.technical.scopeId",
  recordId: "subject.technical.recordId",
  modelId: "consent.technical.modelId",
  provider: "consent.technical.provider",
  endpoint: "consent.technical.endpoint",
  consentId: "consent.technical.consentId",
  requestId: "deletion.technical.requestId",
  certificateId: "deletion.technical.certificateId",
};

type TechnicalPair = readonly [label: string, value: string];
type Translate = (key: P71MessageKey, params?: P71MessageParams) => string;

function collectTechnicalFields(
  t: Translate,
  base: readonly (readonly [string, P71TechnicalValue])[],
  extra?: P71TechnicalFields,
): TechnicalPair[] {
  const seen = new Set<string>();
  const out: TechnicalPair[] = [];
  const add = (key: string, raw: P71TechnicalValue): void => {
    if (raw === undefined || raw === null || raw === "") return;
    if (seen.has(key)) return;
    seen.add(key);
    const labelKey = TECHNICAL_LABEL_KEYS[key];
    const label = labelKey ? t(labelKey) : key;
    out.push([label, String(raw)]);
  };
  for (const [key, value] of base) add(key, value);
  if (extra) {
    for (const key of Object.keys(extra).sort((a, b) => a.localeCompare(b))) {
      add(key, extra[key]);
    }
  }
  return out;
}

function renderTechnicalDetails(prefix: string, t: Translate, pairs: readonly TechnicalPair[]): string {
  const body =
    pairs.length > 0
      ? `<dl class="p71-details__list">${pairs
          .map(
            ([label, value]) =>
              `<dt>${escapeP71Html(label)}</dt><dd><code>${escapeP71Html(value)}</code></dd>`,
          )
          .join("")}</dl>`
      : `<p class="p71-details__empty">${escapeP71Html(t("common.none"))}</p>`;
  return `<details class="p71-details" id="${escapeP71Html(prefix)}-technical"><summary>${escapeP71Html(
    t("common.details"),
  )}</summary>${body}</details>`;
}

type SubjectStatus = "confirmed" | "needs_review" | "removed" | "uncertain" | "unknown";

const SUBJECT_STATUS_KEYS: Record<SubjectStatus, P71MessageKey> = {
  confirmed: "subject.status.confirmed",
  needs_review: "subject.status.needs_review",
  removed: "subject.status.removed",
  uncertain: "subject.status.uncertain",
  unknown: "subject.status.unknown",
};

function normalizeSubjectStatus(value: unknown): SubjectStatus {
  const raw =
    typeof value === "string"
      ? value.trim().toLowerCase().replace(/[\s-]+/gu, "_")
      : "";
  if (raw === "confirmed" || raw === "accepted" || raw === "ok" || raw === "verified") {
    return "confirmed";
  }
  if (raw === "needs_review" || raw === "review" || raw === "pending") return "needs_review";
  if (raw === "removed" || raw === "deleted") return "removed";
  if (raw === "uncertain" || raw === "contested") return "uncertain";
  return "unknown";
}

export interface P71SubjectKnowledgeItem {
  id: string;
  label: string;
  summary?: string;
  status?: string;
  updatedAt?: string;
  source?: string;
  technical?: P71TechnicalFields;
  technicalIds?: P71TechnicalFields;
}

export interface P71SubjectKnowledgeViewInput {
  locale?: string;
  id?: string;
  subjectName?: string;
  subject?: string;
  scopeName?: string;
  items?: readonly P71SubjectKnowledgeItem[];
  records?: readonly P71SubjectKnowledgeItem[];
  entries?: readonly P71SubjectKnowledgeItem[];
  technical?: P71TechnicalFields;
  technicalIds?: P71TechnicalFields;
  /** When false, omit data-item-id hooks (e.g. summary panels beside a live list). */
  itemDataIds?: boolean;
}

/**
 * Render the plain-language subject-knowledge panel with collapsible technical
 * identifiers, semantic landmarks, live count/empty status and native list
 * semantics.
 */
export function renderSubjectKnowledgeView(input: P71SubjectKnowledgeViewInput = {}): string {
  const locale = normalizeP71Locale(input.locale);
  const t: Translate = (key, params) => p71Message(locale, key, params);
  const prefix = safeDomPrefix(input.id, "p71-subject-review");
  const titleId = `${prefix}-title`;
  const introId = `${prefix}-intro`;
  const listId = `${prefix}-list`;
  const countId = `${prefix}-count`;
  const rawItems = input.items ?? input.records ?? input.entries;
  const items = Array.isArray(rawItems) ? rawItems : [];
  const subjectName = textOr(input.subjectName ?? input.subject, t("subject.subjectFallback"));
  const scopeName = textOr(input.scopeName, "");
  const countText =
    items.length === 1
      ? t("subject.countOne")
      : t("subject.countMany", { count: items.length });

  const metaParts = [
    `<span class="p71-subject-review__meta-item"><span class="p71-subject-review__meta-label">${escapeP71Html(
      t("subject.subjectLabel"),
    )}:</span> <strong>${escapeP71Html(subjectName)}</strong></span>`,
  ];
  if (scopeName.length > 0) {
    metaParts.push(
      `<span class="p71-subject-review__meta-item"><span class="p71-subject-review__meta-label">${escapeP71Html(
        t("subject.scopeLabel"),
      )}:</span> ${escapeP71Html(scopeName)}</span>`,
    );
  }

  let body = "";
  if (items.length === 0) {
    body = `<p id="${escapeP71Html(listId)}" class="p71-subject-review__empty" role="status" aria-live="polite" aria-atomic="true" tabindex="-1">${escapeP71Html(
      t("subject.empty"),
    )}</p>`;
  } else {
    const renderedItems = items
      .map((item, index) => {
        const itemPrefix = `${prefix}-item-${index + 1}`;
        const label = textOr(item.label, t("subject.itemFallback"));
        const status = normalizeSubjectStatus(item.status);
        const summary = textOr(item.summary, "");
        const meta: string[] = [];
        if (textOr(item.updatedAt, "").length > 0) {
          meta.push(t("subject.updated", { date: item.updatedAt ?? "" }));
        }
        if (textOr(item.source, "").length > 0) {
          meta.push(t("subject.source", { source: item.source ?? "" }));
        }
        const itemTechnical =
          item.technical || item.technicalIds
            ? { ...(item.technical ?? {}), ...(item.technicalIds ?? {}) }
            : undefined;
        const technicalPairs = collectTechnicalFields(
          t,
          [["entryId", textOr(item.id, t("common.notSpecified"))]],
          itemTechnical,
        );
        return `<li class="p71-subject-review__item"><article${input.itemDataIds === false ? "" : ` data-item-id="${escapeP71Html(
          item.id ?? itemPrefix,
        )}"`} tabindex="0" aria-labelledby="${escapeP71Html(
          itemPrefix,
        )}-label"><h3 id="${escapeP71Html(itemPrefix)}-label" class="p71-subject-review__item-label">${escapeP71Html(
          label,
        )}</h3>${
          summary.length > 0
            ? `<p class="p71-subject-review__item-summary">${escapeP71Html(summary)}</p>`
            : ""
        }<p class="p71-subject-review__item-status"><span class="p71-subject-review__status-label">${escapeP71Html(
          t("subject.statusLabel"),
        )}:</span> <span class="p71-subject-review__status" data-status="${escapeP71Html(
          status,
        )}">${escapeP71Html(t(SUBJECT_STATUS_KEYS[status]))}</span></p>${
          meta.length > 0
            ? `<p class="p71-subject-review__item-meta">${meta.map(escapeP71Html).join(" · ")}</p>`
            : ""
        }${renderTechnicalDetails(itemPrefix, t, technicalPairs)}</article></li>`;
      })
      .join("");
    body = `<p id="${escapeP71Html(countId)}" class="p71-subject-review__count" role="status" aria-live="polite" aria-atomic="true" tabindex="-1">${escapeP71Html(
      countText,
    )}</p><ul id="${escapeP71Html(listId)}" class="p71-subject-review__list" aria-labelledby="${escapeP71Html(
      titleId,
    )}">${renderedItems}</ul>`;
  }

  const topTechnical =
    input.technical || input.technicalIds
      ? { ...(input.technical ?? {}), ...(input.technicalIds ?? {}) }
      : undefined;
  const topTechnicalPairs = collectTechnicalFields(t, [], topTechnical);
  const topDetails =
    items.length === 0 || topTechnicalPairs.length > 0
      ? renderTechnicalDetails(prefix, t, topTechnicalPairs)
      : "";

  return `<section class="p71-subject-review" id="${escapeP71Html(
    prefix,
  )}" role="region" aria-labelledby="${escapeP71Html(titleId)}" aria-describedby="${escapeP71Html(
    introId,
  )}" lang="${locale}" data-p71="subject-knowledge" data-locale="${locale}"><header class="p71-subject-review__header"><h2 id="${escapeP71Html(
    titleId,
  )}">${escapeP71Html(t("subject.title"))}</h2><p id="${escapeP71Html(
    introId,
  )}" class="p71-subject-review__intro">${escapeP71Html(
    t("subject.intro"),
  )}</p></header><p class="p71-subject-review__meta">${metaParts.join(
    " ",
  )}</p>${body}${topDetails}</section>`;
}

type ConsentStatus = "pending" | "granted" | "local_only" | "withdrawn" | "unknown";

const CONSENT_STATUS_KEYS: Record<ConsentStatus, P71MessageKey> = {
  pending: "consent.status.pending",
  granted: "consent.status.granted",
  local_only: "consent.status.local_only",
  withdrawn: "consent.status.withdrawn",
  unknown: "consent.status.unknown",
};

function normalizeConsentStatus(value: unknown): ConsentStatus {
  const raw =
    typeof value === "string"
      ? value.trim().toLowerCase().replace(/[\s-]+/gu, "_")
      : "";
  if (raw === "granted" || raw === "grant" || raw === "allowed" || raw === "allow") {
    return "granted";
  }
  if (
    raw === "local_only" ||
    raw === "local" ||
    raw === "keep_local" ||
    raw === "kept_local" ||
    raw === "declined" ||
    raw === "decline"
  ) {
    return "local_only";
  }
  if (raw === "withdrawn" || raw === "withdraw" || raw === "revoked" || raw === "revoke") {
    return "withdrawn";
  }
  if (raw === "pending" || raw === "not_given" || raw === "unset" || raw === "") {
    return "pending";
  }
  return "unknown";
}

export interface P71ModelConsentPanelInput {
  locale?: string;
  id?: string;
  modelName?: string;
  model?: string;
  modelId?: string;
  provider?: string;
  endpoint?: string;
  consentId?: string;
  status?: string;
  dataSent?: readonly string[];
  data?: readonly string[];
  storage?: string;
  cost?: string;
  undo?: string;
  action?: string;
  method?: "post" | "get" | string;
  technical?: P71TechnicalFields;
  technicalIds?: P71TechnicalFields;
}

/**
 * Render the explicit model-consent panel. The three native submit controls
 * are always present (`Grant`, `Keep local`, `Withdraw` in EN; localised in
 * DE), the current state is announced in a polite live status region, and the
 * model ID/provider/endpoint/consent ID live in collapsible technical details.
 */
export function renderModelConsentPanel(input: P71ModelConsentPanelInput = {}): string {
  const locale = normalizeP71Locale(input.locale);
  const t: Translate = (key, params) => p71Message(locale, key, params);
  const prefix = safeDomPrefix(input.id, "p71-model-consent");
  const titleId = `${prefix}-title`;
  const introId = `${prefix}-intro`;
  const statusId = `${prefix}-status`;
  const legendId = `${prefix}-legend`;
  const hintId = `${prefix}-hint`;
  const dataSentId = `${prefix}-data-sent`;
  const status = normalizeConsentStatus(input.status);
  const modelName = textOr(input.modelName ?? input.model, t("consent.modelFallback"));

  const rawData = input.dataSent ?? input.data;
  const dataSentItems = Array.isArray(rawData)
    ? rawData.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    : [];
  let dataSentHtml: string;
  if (dataSentItems.length > 0) {
    dataSentHtml = `<ul id="${escapeP71Html(dataSentId)}" class="p71-model-consent__data">${dataSentItems
      .map((entry) => `<li>${escapeP71Html(entry)}</li>`)
      .join("")}</ul>`;
  } else if (Array.isArray(rawData) || status === "local_only" || status === "pending") {
    dataSentHtml = `<p id="${escapeP71Html(dataSentId)}">${escapeP71Html(t("consent.dataSentNone"))}</p>`;
  } else {
    dataSentHtml = `<p id="${escapeP71Html(dataSentId)}">${escapeP71Html(t("common.notSpecified"))}</p>`;
  }

  const technicalPairs = collectTechnicalFields(
    t,
    [
      ["modelId", input.modelId],
      ["provider", input.provider],
      ["endpoint", input.endpoint],
      ["consentId", input.consentId],
    ],
    input.technical || input.technicalIds
      ? { ...(input.technical ?? {}), ...(input.technicalIds ?? {}) }
      : undefined,
  );

  const method = input.method === "get" ? "get" : "post";
  const action = textOr(input.action, "");
  const actionAttr = action.length > 0 ? ` action="${escapeP71Html(action)}"` : "";
  const statusKey = CONSENT_STATUS_KEYS[status];
  const button = (
    actionName: "grant" | "keep_local" | "withdraw",
    labelKey: P71MessageKey,
    ariaKey: P71MessageKey,
    pressed: boolean,
  ): string =>
    `<button type="submit" class="p71-model-consent__button" name="consent" value="${actionName}" data-consent-action="${actionName}" aria-pressed="${
      pressed ? "true" : "false"
    }" aria-describedby="${escapeP71Html(hintId)}" aria-label="${escapeP71Html(
      t(ariaKey, { model: modelName }),
    )}">${escapeP71Html(t(labelKey))}</button>`;

  return `<section class="p71-model-consent" id="${escapeP71Html(
    prefix,
  )}" role="region" aria-labelledby="${escapeP71Html(titleId)}" aria-describedby="${escapeP71Html(
    introId,
  )} ${escapeP71Html(hintId)}" lang="${locale}" data-p71="model-consent" data-locale="${locale}" data-state="${escapeP71Html(
    status,
  )}"><header class="p71-model-consent__header"><h2 id="${escapeP71Html(
    titleId,
  )}">${escapeP71Html(t("consent.title"))}</h2><p id="${escapeP71Html(
    introId,
  )}" class="p71-model-consent__intro">${escapeP71Html(
    t("consent.intro"),
  )}</p></header><p id="${escapeP71Html(
    statusId,
  )}" class="p71-model-consent__status" role="status" aria-live="polite" aria-atomic="true" tabindex="-1"><span class="p71-model-consent__status-label">${escapeP71Html(
    t("consent.statusLabel"),
  )}:</span> <strong>${escapeP71Html(
    t(statusKey),
  )}</strong></p><dl class="p71-model-consent__facts"><dt>${escapeP71Html(
    t("consent.modelLabel"),
  )}</dt><dd>${escapeP71Html(
    modelName,
  )}</dd><dt>${escapeP71Html(t("consent.dataSent"))}</dt><dd>${dataSentHtml}</dd><dt>${escapeP71Html(
    t("consent.storage"),
  )}</dt><dd>${escapeP71Html(
    textOr(input.storage, t("common.notSpecified")),
  )}</dd><dt>${escapeP71Html(t("consent.cost"))}</dt><dd>${escapeP71Html(
    textOr(input.cost, t("common.notSpecified")),
  )}</dd><dt>${escapeP71Html(t("consent.undo"))}</dt><dd>${escapeP71Html(
    textOr(input.undo, t("common.notSpecified")),
  )}</dd></dl><form class="p71-model-consent__form" method="${method}"${actionAttr}><fieldset aria-describedby="${escapeP71Html(
    hintId,
  )}"><legend id="${escapeP71Html(
    legendId,
  )}">${escapeP71Html(
    t("consent.legend"),
  )}</legend><p id="${escapeP71Html(
    hintId,
  )}" class="p71-model-consent__hint">${escapeP71Html(
    t("consent.hint"),
  )}</p><div class="p71-model-consent__actions" role="group" aria-labelledby="${escapeP71Html(
    legendId,
  )}">${button(
    "grant",
    "consent.grant",
    "consent.grantAria",
    status === "granted",
  )}${button(
    "keep_local",
    "consent.keepLocal",
    "consent.keepLocalAria",
    status === "local_only",
  )}${button(
    "withdraw",
    "consent.withdraw",
    "consent.withdrawAria",
    status === "withdrawn",
  )}</div></fieldset></form>${renderTechnicalDetails(prefix, t, technicalPairs)}</section>`;
}

type DeletionLocalStatus = "deleted" | "pending" | "requested" | "unknown";

const DELETION_LOCAL_KEYS: Record<DeletionLocalStatus, P71MessageKey> = {
  deleted: "deletion.localDeleted",
  pending: "deletion.localPending",
  requested: "deletion.localRequested",
  unknown: "deletion.localUnknown",
};

function normalizeDeletionStatus(value: unknown): DeletionLocalStatus {
  const raw =
    typeof value === "string"
      ? value.trim().toLowerCase().replace(/[\s-]+/gu, "_")
      : "";
  if (raw === "deleted" || raw === "local_deleted" || raw === "deleted_local" || raw === "complete") {
    return "deleted";
  }
  if (raw === "pending" || raw === "queued") return "pending";
  if (raw === "requested" || raw === "request") return "requested";
  return "unknown";
}

export interface P71DeletionScopeNoticeInput {
  locale?: string;
  id?: string;
  localStatus?: string;
  status?: string;
  localDeleted?: boolean;
  offlineReplicas?: number | null;
  offlineBackups?: number | null;
  replicas?: number | null;
  backups?: number | null;
  knownCopies?: readonly string[];
  copies?: readonly string[];
  scopeId?: string;
  requestId?: string;
  certificateId?: string;
  technical?: P71TechnicalFields;
  technicalIds?: P71TechnicalFields;
}

/**
 * Render the explicit local-only deletion scope notice. It names both the
 * local copy state and the unproven offline replicas/backups, so a subject is
 * never told that deleting locally erases every copy.
 */
export function renderDeletionScopeNotice(input: P71DeletionScopeNoticeInput = {}): string {
  const locale = normalizeP71Locale(input.locale);
  const t: Translate = (key, params) => p71Message(locale, key, params);
  const prefix = safeDomPrefix(input.id, "p71-deletion-scope");
  const titleId = `${prefix}-title`;
  const introId = `${prefix}-intro`;
  const localTitleId = `${prefix}-local-title`;
  const offlineTitleId = `${prefix}-offline-title`;
  const copiesTitleId = `${prefix}-copies-title`;
  const localStatus = normalizeDeletionStatus(
    input.localStatus ?? input.status ?? (input.localDeleted === true ? "deleted" : undefined),
  );
  const offlineReplicas = input.offlineReplicas ?? input.replicas;
  const offlineBackups = input.offlineBackups ?? input.backups;
  const countText = (value: number | null | undefined): string => {
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      return t("deletion.count", { count: Math.floor(value) });
    }
    return t("deletion.countUnknown");
  };
  const rawKnownCopies = input.knownCopies ?? input.copies;
  const knownCopies = Array.isArray(rawKnownCopies)
    ? rawKnownCopies.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    : [];
  const copiesHtml =
    knownCopies.length > 0
      ? `<h4 id="${escapeP71Html(copiesTitleId)}" class="p71-deletion-scope__copies-title">${escapeP71Html(
          t("deletion.knownCopiesHeading"),
        )}</h4><ul class="p71-deletion-scope__copies" aria-labelledby="${escapeP71Html(
          copiesTitleId,
        )}">${knownCopies.map((name) => `<li>${escapeP71Html(name)}</li>`).join("")}</ul>`
      : "";
  const technicalPairs = collectTechnicalFields(
    t,
    [
      ["scopeId", input.scopeId],
      ["requestId", input.requestId],
      ["certificateId", input.certificateId],
    ],
    input.technical || input.technicalIds
      ? { ...(input.technical ?? {}), ...(input.technicalIds ?? {}) }
      : undefined,
  );

  return `<section class="p71-deletion-scope" id="${escapeP71Html(
    prefix,
  )}" role="region" aria-labelledby="${escapeP71Html(titleId)}" aria-describedby="${escapeP71Html(
    introId,
  )}" lang="${locale}" data-p71="deletion-scope" data-locale="${locale}"><header class="p71-deletion-scope__header"><h2 id="${escapeP71Html(
    titleId,
  )}">${escapeP71Html(t("deletion.title"))}</h2><p id="${escapeP71Html(
    introId,
  )}" class="p71-deletion-scope__intro">${escapeP71Html(
    t("deletion.intro"),
  )}</p></header><p class="p71-deletion-scope__badge" role="status" aria-live="polite" aria-atomic="true" tabindex="-1">${escapeP71Html(
    t("deletion.localOnlyBadge"),
  )}</p><section class="p71-deletion-scope__local" aria-labelledby="${escapeP71Html(
    localTitleId,
  )}"><h3 id="${escapeP71Html(
    localTitleId,
  )}">${escapeP71Html(
    t("deletion.localHeading"),
  )}</h3><p><span class="p71-deletion-scope__local-label">${escapeP71Html(
    t("deletion.localStatusLabel"),
  )}:</span> <strong>${escapeP71Html(
    t(DELETION_LOCAL_KEYS[localStatus]),
  )}</strong></p></section><section class="p71-deletion-scope__offline" aria-labelledby="${escapeP71Html(
    offlineTitleId,
  )}"><h3 id="${escapeP71Html(
    offlineTitleId,
  )}">${escapeP71Html(
    t("deletion.offlineHeading"),
  )}</h3><p class="p71-deletion-scope__offline-notice">${escapeP71Html(
    t("deletion.offlineNotice"),
  )}</p><p class="p71-deletion-scope__no-proof">${escapeP71Html(
    t("deletion.noProof"),
  )}</p><dl class="p71-deletion-scope__counts"><dt>${escapeP71Html(
    t("deletion.replicasLabel"),
  )}</dt><dd>${escapeP71Html(countText(offlineReplicas))}</dd><dt>${escapeP71Html(
    t("deletion.backupsLabel"),
  )}</dt><dd>${escapeP71Html(
    countText(offlineBackups),
  )}</dd></dl>${copiesHtml}</section>${renderTechnicalDetails(prefix, t, technicalPairs)}</section>`;
}
