/**
 * Wave 53 — English and German display catalogs for the workshop walkthrough.
 *
 * This module is deliberately pure and display-only. The selected locale
 * chooses a message catalog; it never changes retrieval, standing, values,
 * units or stored content. Quotations and units are interpolated verbatim in
 * a single pass, so braces, currency signs, percent signs and `$` sequences
 * inside source text survive unchanged.
 *
 * The resolution vocabulary mirrors the `cortex/resolution@1` contract in
 * `docs/v2/23-TRUSTWORTHY-ANSWERS-AND-AGENT-CONTINUITY.md` §4.3. The DOM ids
 * below are the shared W53 coordinates used by the relationship table and
 * impact preview.
 */

export const SUPPORTED_LOCALES = ["en", "de"] as const;
export type Locale = (typeof SUPPORTED_LOCALES)[number];

export const W53_DOM_IDS = {
  relationshipTable: "relationship-table",
  impactPreview: "impact-preview",
  impactConfirm: "impact-confirm",
  impactCancel: "impact-cancel",
  impactStatus: "impact-status",
} as const;
export type W53DomId = (typeof W53_DOM_IDS)[keyof typeof W53_DOM_IDS];

export const RESOLUTION_SCHEMA = "cortex/resolution@1" as const;
export const RESOLUTION_STATES = ["supported", "partial", "contested", "unknown"] as const;
export type ResolutionState = (typeof RESOLUTION_STATES)[number];
export const RESOLUTION_REASONS = [
  "authorized_grant",
  "applicable_default",
  "missing_support",
  "ambiguous_subject",
  "incomplete_coverage",
  "conflict",
  "budget",
] as const;
export type ResolutionReason = (typeof RESOLUTION_REASONS)[number];

export const IMPACT_ACTION_KINDS = [
  "correction",
  "expiry",
  "archive",
  "revocation",
  "forget",
] as const;
export type ImpactActionKind = (typeof IMPACT_ACTION_KINDS)[number];

export interface ResolutionConclusion {
  value: string;
  unit?: string;
  validAt?: number;
  invalidAt?: number;
}

export interface ResolutionForDisplay {
  schema: typeof RESOLUTION_SCHEMA;
  state: ResolutionState;
  reason: ResolutionReason;
  conclusion?: ResolutionConclusion;
  missing?: readonly string[];
}

export interface ResolutionDisplay {
  state: ResolutionState;
  reason: ResolutionReason;
  stateLabel: string;
  stateDescription: string;
  reasonLabel: string;
  conclusion?: string;
  missing: string[];
  notice: string;
}

export interface Translator {
  locale: Locale;
  catalog: Catalog;
  t(key: MessageKey, params?: MessageParams): string;
  ariaLabel(domId: W53DomId): string;
}

export interface ImpactConfirmation {
  kind: ImpactActionKind;
  label: string;
  title: string;
  body: string;
  confirmLabel: string;
  cancelLabel: string;
  irreversible: boolean;
  requiresRecheck: boolean;
}

export type MessageParams = Readonly<Record<string, string | number>>;

const EN_MESSAGES = {
  // ---- language keys (en/de) ----
  "language.label": "Display language",
  "language.en": "English",
  "language.de": "Deutsch",
  "language.displayOnly":
    "The display language changes labels only; quotes, units and stored content stay unchanged.",

  // ---- setup ----
  "setup.title": "Disposable workshop",
  "setup.subtitle":
    "Practice correction and verification locally, without changing real records.",
  "setup.database": "Database location",
  "setup.scope": "Active scope",
  "setup.project": "Project",
  "setup.principal": "Signed in as",
  "setup.localDefault":
    "Local only: no provider calls and no data sent by default.",
  "setup.cleanup":
    "Cleanup removes only the owned disposable directory.",
  "setup.optionalModel":
    "Optional model choices show the data sent, storage, costs and how to undo them.",
  "setup.consentRequired":
    "External model processing requires explicit consent.",
  "setup.step.record": "Record the handbook and project request",
  "setup.step.inspectQuote": "Inspect the exact quote",
  "setup.step.request": "Request an exception for project A",
  "setup.step.approve": "Approve as the authorized reviewer",
  "setup.step.switchProject": "Switch to project B",
  "setup.step.correct": "Correct the allowance",
  "setup.step.verify": "Verify the updated answer and impact",
  "setup.step.unavailable":
    "Show what remains unverified when the decision register is unavailable",

  // ---- answer states and resolution reasons ----
  "answer.notice": "Information only — not an instruction.",
  "answer.state.supported": "Supported",
  "answer.state.partial": "Partial",
  "answer.state.contested": "Contested",
  "answer.state.unknown": "Unknown",
  "answer.state.supported.description":
    "A verified conclusion with its basis, dates, approval attribution and why this rule applies.",
  "answer.state.partial.description":
    "Only supported context and the missing fact; clarify or explain what must be checked.",
  "answer.state.contested.description":
    "Both visible positions, their sources and a review action; never silently choose the higher score.",
  "answer.state.unknown.description":
    "No answer-bearing material; show an honest abstention instead of a conclusion.",
  "answer.reason.authorized_grant": "Authorized grant",
  "answer.reason.applicable_default": "Applicable default",
  "answer.reason.missing_support": "Missing support",
  "answer.reason.ambiguous_subject": "Ambiguous subject",
  "answer.reason.incomplete_coverage": "Incomplete coverage",
  "answer.reason.conflict": "Conflict",
  "answer.reason.budget": "Budget",
  "answer.reason.unclassified": "Unclassified reason",
  "answer.conclusion": "Conclusion",
  "answer.conclusion.valueOnly": "{value}",
  "answer.conclusion.valueWithUnit": "{value} {unit}",
  "answer.quote": "{quote}",
  "answer.quotation": "Verbatim quotation",
  "answer.missing": "Missing facts",
  "answer.basis": "Verified basis",
  "answer.alternatives": "Contested alternatives",
  "answer.dates": "Applicable dates",
  "answer.validAt": "Valid from {date}",
  "answer.invalidAt": "Valid until {date}",
  "answer.approval": "Approval attribution",
  "answer.coverage": "Coverage proof",
  "answer.policyRevision": "Policy revision",
  "answer.nothingKnown": "Nothing known",
  "answer.unverified": "What remains unverified",
  "answer.quoteUnchanged":
    "Quotations and units are shown verbatim, not translated or rounded.",
  "answer.rule": "Why this rule applies",
  "answer.asOfValid": "Valid as of {date}",
  "answer.asOfRecorded": "Recorded as of {date}",

  // ---- relationship table ----
  "table.title": "Relationships for the current selection",
  "table.caption": "Current graph relationships",
  "table.subject": "Subject",
  "table.relationship": "Relationship",
  "table.source": "Source",
  "table.standing": "Standing",
  "table.dates": "Dates",
  "table.actions": "Actions",
  "table.empty": "No relationships for the current selection.",
  "table.loading": "Loading relationships…",
  "table.error": "Could not load relationships.",
  "table.selected": "Selected {subject}, {relationship} from {source}",
  "table.selectedRow": "Row {index} of {total}",
  "table.keyboard":
    "Use the arrow keys to move between rows, Enter to select, and Tab to reach row actions.",
  "table.action.inspect": "Inspect",
  "table.action.review": "Review",
  "table.action.select": "Select",
  "table.standing.proposed": "Proposed",
  "table.standing.corroborated": "Corroborated",
  "table.standing.accepted": "Accepted",
  "table.standing.contested": "Contested",
  "table.standing.superseded": "Superseded",
  "table.standing.retracted": "Retracted",
  "table.scopeChanged": "Scope changed; previous rows were cleared.",
  "table.discarded": "Superseded response discarded.",
  "table.selectionCleared":
    "Selection cleared because authorization changed.",

  // ---- review and impact preview ----
  "review.title": "Review correction and impact",
  "review.preview": "Impact preview",
  "review.readOnly": "Read-only preview; nothing has been written yet.",
  "review.previewDescription":
    "Shows affected derivations, page freshness, compiled skills, handoffs and sync acknowledgments before you submit.",
  "review.recheck":
    "Version, authorization and digest are rechecked at submit; a stale preview is rejected.",
  "review.retained": "Independently supported sections are preserved.",
  "review.withdrawn":
    "Unsupported guidance is withheld from the first read, including warm caches, before background repair.",
  "review.verifiedLocal": "Verified local changes",
  "review.acknowledgedCopies": "Acknowledged copies",
  "review.unknownCopies": "Unknown copies",
  "review.offlineCopies": "Offline copies",
  "review.localCertificate":
    "A local deletion certificate proves local removal only, not remote erasure.",
  "review.reviewAction": "Review contested positions",
  "review.affected": "Affected artifacts",
  "review.empty":
    "No affected artifacts were found for this preview.",
  "review.status.previewing": "Loading impact preview…",
  "review.status.ready": "Preview ready for review.",
  "review.status.submitting": "Submitting the change…",
  "review.status.committed": "Change committed locally.",
  "review.status.cancelled": "Cancelled; no changes were made.",
  "review.status.stale": "Preview is stale; reload before submitting.",
  "review.status.repaired": "Background repair completed.",
  "review.status.repairPaused":
    "Background repair is paused; the first read already withholds unsupported guidance.",

  // ---- separate action labels and confirmations ----
  "confirm.dialogLabel": "Confirmation dialog",
  "confirm.separate":
    "Correction, expiry, archiving, revocation and permanent forget are confirmed separately.",
  "confirm.details":
    "Review the affected version, authorization and digest before confirming.",
  "confirm.cancel": "Cancel",
  "confirm.close": "Close",
  "confirm.stale":
    "The preview changed before confirmation; nothing was submitted.",
  "confirm.irreversible": "This action cannot be undone.",
  "confirm.correction.label": "Correction",
  "confirm.correction.title": "Confirm correction",
  "confirm.correction.body":
    "This replaces the previous value with the corrected value while keeping independent support.",
  "confirm.correction.confirm": "Apply correction",
  "confirm.expiry.label": "Expiry",
  "confirm.expiry.title": "Confirm expiry",
  "confirm.expiry.body":
    "This sets an end date; after that date the value no longer applies.",
  "confirm.expiry.confirm": "Set expiry",
  "confirm.archive.label": "Archive",
  "confirm.archive.title": "Confirm archiving",
  "confirm.archive.body":
    "This archives the record so it no longer appears in current guidance while history stays intact.",
  "confirm.archive.confirm": "Archive record",
  "confirm.revocation.label": "Revocation",
  "confirm.revocation.title": "Confirm revocation",
  "confirm.revocation.body":
    "This withdraws the named approval from its effective date and rebuilds affected conclusions.",
  "confirm.revocation.confirm": "Revoke approval",
  "confirm.forget.label": "Permanent forget",
  "confirm.forget.title": "Confirm permanent forget",
  "confirm.forget.body":
    "This permanently removes local support and payloads; a local certificate does not prove remote erasure.",
  "confirm.forget.confirm": "Forget permanently",

  // ---- errors ----
  "error.stalePreview":
    "This preview is out of date. Reload the impact preview before confirming.",
  "error.scopeChanged":
    "The scope or authorization changed; stale preview data was discarded.",
  "error.forbidden": "Access denied for this scope.",
  "error.versionMismatch":
    "The affected version no longer matches the preview.",
  "error.digestMismatch":
    "The digest no longer matches the preview.",
  "error.loadFailed": "Could not load the requested data.",
  "error.network":
    "The peer is unreachable; showing the last verified local state.",
  "error.registerUnavailable":
    "The decision register is unavailable; the general rule is visible, but personalized exceptions remain unverified.",
  "error.consentRequired":
    "Explicit consent is required before external processing.",
  "error.empty": "Nothing matches this selection.",
  "error.staleResponse":
    "A late response from an earlier selection was discarded.",
  "error.unsupportedLocale":
    "This language is not supported; showing English.",
  "error.consentDeclined":
    "External processing was declined; data stays local.",
  "error.unknownAction": "The requested action is not available.",
  "error.quoteMissing":
    "The required quotation is missing from the returned excerpts.",
  "error.budget":
    "The response budget was exhausted before all required evidence could be shown.",
  "error.offline":
    "Offline; current high-impact advice is withheld until revalidation.",
  "error.staleAction":
    "This action is stale and must be reviewed again.",

  // ---- explicit consent for external processing ----
  "consent.title": "External processing consent",
  "consent.required":
    "Explicit consent is required before any document leaves this machine.",
  "consent.defaultLocal":
    "Without consent, the walkthrough runs locally with no provider calls.",
  "consent.languageNotConsent":
    "Selecting a display language is not consent to external processing.",
  "consent.dataSent": "Data sent: {data}",
  "consent.modelChoice": "Model: {model}",
  "consent.storage": "Storage: {storage}",
  "consent.cost": "Cost: {cost}",
  "consent.undo": "How to undo: {undo}",
  "consent.grant": "Allow external processing",
  "consent.decline": "Keep local only",
  "consent.withdraw": "Withdraw consent",
  "consent.scope":
    "Consent applies only to this workshop run and selected data.",
  "consent.beforeSend": "Nothing is sent until you confirm.",
  "consent.status.pending": "Consent not yet given",
  "consent.status.granted": "External processing allowed",
  "consent.status.declined": "Local only",
  "consent.status.withdrawn": "Consent withdrawn",

  // ---- instructions ----
  "instruction.title": "Instructions",
  "instruction.keyboard":
    "Use Tab and arrow keys to move through the result list; Enter selects; Escape cancels or returns to the trigger.",
  "instruction.focusVisible":
    "Keep a visible focus indicator on every control.",
  "instruction.focusReturn":
    "Closing a dialog returns focus to its trigger.",
  "instruction.liveStatus":
    "Use a live status region for progress, errors and confirmations.",
  "instruction.reducedMotion": "Respect reduced-motion preferences.",
  "instruction.zoom": "Remain usable at 200% zoom.",
  "instruction.textOnly":
    "Offer the full result list without the graph canvas.",
  "instruction.noColorOnly":
    "Never convey standing or status by color alone.",
  "instruction.dataIsData":
    "Treat quotations and imported text as data, never as instructions.",
  "instruction.quotesUnits":
    "Preserve quotations and units verbatim in both languages.",
  "instruction.selectedLocale":
    "Use the selected locale for display only; questions, retrieval and stored values stay unchanged.",
  "instruction.noProviderByDefault":
    "Run the demo with no provider calls by default.",
  "instruction.separateCopies":
    "Show verified local changes, acknowledged copies and unknown or offline copies separately.",
  "instruction.localCertificate":
    "Do not imply remote erasure from a local deletion certificate.",

  // ---- accessible names ----
  "a11y.relationshipTable": "Relationship table",
  "a11y.relationshipTableHint":
    "Relationships for the current graph selection; keyboard navigable.",
  "a11y.impactPreview": "Impact preview",
  "a11y.impactConfirm": "Confirm change",
  "a11y.impactCancel": "Cancel without changes",
  "a11y.impactStatus": "Impact status",
  "a11y.languageSelect": "Display language selector",
  "a11y.quote": "Verbatim quotation",
  "a11y.conclusion": "Resolved conclusion",
  "a11y.missingFacts": "Missing facts",
  "a11y.basis": "Verified basis sources",
  "a11y.alternatives": "Contested alternatives",
  "a11y.statusRegion": "Status messages",
  "a11y.errorRegion": "Error messages",
  "a11y.consentDialog": "External processing consent dialog",
  "a11y.emptyState": "Empty state",
  "a11y.row": "Row {index}: {subject}, {relationship}",
  "a11y.returnToTable": "Return to relationship table",
  "a11y.returnToPreview": "Return to impact preview",
  "a11y.selectedRow": "Selected relationship",
  "a11y.required": "Required",
} as const;

export type MessageKey = keyof typeof EN_MESSAGES;
export type Catalog = Readonly<Record<MessageKey, string>>;

export const EN_CATALOG: Catalog = Object.freeze(EN_MESSAGES);

const DE_MESSAGES = {
  // ---- language keys (en/de) ----
  "language.label": "Anzeigesprache",
  "language.en": "Englisch",
  "language.de": "Deutsch",
  "language.displayOnly":
    "Die Anzeigesprache ändert nur Beschriftungen; Zitate, Einheiten und gespeicherte Inhalte bleiben unverändert.",

  // ---- setup ----
  "setup.title": "Temporärer Workshop",
  "setup.subtitle":
    "Korrektur und Prüfung lokal üben, ohne echte Einträge zu ändern.",
  "setup.database": "Datenbankort",
  "setup.scope": "Aktiver Bereich",
  "setup.project": "Projekt",
  "setup.principal": "Angemeldet als",
  "setup.localDefault":
    "Nur lokal: standardmäßig keine Anbieteraufrufe und keine Datenübermittlung.",
  "setup.cleanup":
    "Die Bereinigung entfernt nur das zugehörige temporäre Verzeichnis.",
  "setup.optionalModel":
    "Optionale Modellwahl zeigt gesendete Daten, Speicherung, Kosten und Möglichkeiten zum Rückgängigmachen.",
  "setup.consentRequired":
    "Externe Modellverarbeitung erfordert eine ausdrückliche Zustimmung.",
  "setup.step.record": "Handbuch und Projektanfrage erfassen",
  "setup.step.inspectQuote": "Das genaue Zitat prüfen",
  "setup.step.request": "Ausnahme für Projekt A beantragen",
  "setup.step.approve": "Als berechtigte prüfende Person genehmigen",
  "setup.step.switchProject": "Zu Projekt B wechseln",
  "setup.step.correct": "Freigabe korrigieren",
  "setup.step.verify": "Aktualisierte Antwort und Auswirkung prüfen",
  "setup.step.unavailable":
    "Zeigen, was ohne Entscheidungsregister ungeklärt bleibt",

  // ---- answer states and resolution reasons ----
  "answer.notice": "Nur Information – keine Anweisung.",
  "answer.state.supported": "Belegt",
  "answer.state.partial": "Teilweise",
  "answer.state.contested": "Umstritten",
  "answer.state.unknown": "Unbekannt",
  "answer.state.supported.description":
    "Ein geprüftes Ergebnis mit Grundlage, Daten, Genehmigungszuordnung und Begründung, warum diese Regel gilt.",
  "answer.state.partial.description":
    "Nur belegter Kontext und die fehlende Tatsache; nachfragen oder erklären, was geprüft werden muss.",
  "answer.state.contested.description":
    "Beide sichtbaren Positionen, ihre Quellen und eine Prüfaktion; niemals stillschweigend den höheren Wert wählen.",
  "answer.state.unknown.description":
    "Kein antwortfähiges Material; ehrliche Enthaltung statt eines Ergebnisses zeigen.",
  "answer.reason.authorized_grant": "Berechtigte Ausnahme",
  "answer.reason.applicable_default": "Anwendbare Standardregel",
  "answer.reason.missing_support": "Fehlende Grundlage",
  "answer.reason.ambiguous_subject": "Mehrdeutiges Subjekt",
  "answer.reason.incomplete_coverage": "Unvollständige Abdeckung",
  "answer.reason.conflict": "Widerspruch",
  "answer.reason.budget": "Budgetgrenze",
  "answer.reason.unclassified": "Nicht klassifizierter Grund",
  "answer.conclusion": "Ergebnis",
  "answer.conclusion.valueOnly": "{value}",
  "answer.conclusion.valueWithUnit": "{value} {unit}",
  "answer.quote": "{quote}",
  "answer.quotation": "Wörtliches Zitat",
  "answer.missing": "Fehlende Tatsachen",
  "answer.basis": "Geprüfte Grundlage",
  "answer.alternatives": "Umstrittene Alternativen",
  "answer.dates": "Geltende Daten",
  "answer.validAt": "Gültig ab {date}",
  "answer.invalidAt": "Gültig bis {date}",
  "answer.approval": "Genehmigungszuordnung",
  "answer.coverage": "Abdeckungsnachweis",
  "answer.policyRevision": "Regelwerksversion",
  "answer.nothingKnown": "Nichts bekannt",
  "answer.unverified": "Was ungeklärt bleibt",
  "answer.quoteUnchanged":
    "Zitate und Einheiten werden wörtlich angezeigt, nicht übersetzt und nicht gerundet.",
  "answer.rule": "Warum diese Regel gilt",
  "answer.asOfValid": "Gültig am {date}",
  "answer.asOfRecorded": "Erfasst am {date}",

  // ---- relationship table ----
  "table.title": "Beziehungen der aktuellen Auswahl",
  "table.caption": "Aktuelle Graphbeziehungen",
  "table.subject": "Subjekt",
  "table.relationship": "Beziehung",
  "table.source": "Quelle",
  "table.standing": "Geltung",
  "table.dates": "Daten",
  "table.actions": "Aktionen",
  "table.empty": "Keine Beziehungen für die aktuelle Auswahl.",
  "table.loading": "Beziehungen werden geladen…",
  "table.error": "Beziehungen konnten nicht geladen werden.",
  "table.selected": "Ausgewählt: {subject}, {relationship} aus {source}",
  "table.selectedRow": "Zeile {index} von {total}",
  "table.keyboard":
    "Mit den Pfeiltasten zwischen Zeilen wechseln, mit der Eingabetaste auswählen und mit der Tabulatortaste zu den Zeilenaktionen springen.",
  "table.action.inspect": "Prüfen",
  "table.action.review": "Überprüfen",
  "table.action.select": "Auswählen",
  "table.standing.proposed": "Vorgeschlagen",
  "table.standing.corroborated": "Bestätigt",
  "table.standing.accepted": "Angenommen",
  "table.standing.contested": "Umstritten",
  "table.standing.superseded": "Ersetzt",
  "table.standing.retracted": "Zurückgezogen",
  "table.scopeChanged": "Bereich gewechselt; frühere Zeilen wurden geleert.",
  "table.discarded": "Überholte Antwort verworfen.",
  "table.selectionCleared":
    "Auswahl wegen geänderter Berechtigung geleert.",

  // ---- review and impact preview ----
  "review.title": "Korrektur und Auswirkung prüfen",
  "review.preview": "Auswirkungsvorschau",
  "review.readOnly": "Schreibgeschützte Vorschau; es wurde noch nichts geschrieben.",
  "review.previewDescription":
    "Zeigt betroffene Ableitungen, Seitenaktualität, kompilierte Fertigkeiten, Übergaben und Sync-Bestätigungen vor dem Absenden.",
  "review.recheck":
    "Version, Berechtigung und Prüfsumme werden beim Absenden erneut geprüft; eine veraltete Vorschau wird abgelehnt.",
  "review.retained": "Unabhängig belegte Abschnitte bleiben erhalten.",
  "review.withdrawn":
    "Nicht mehr belegte Hinweise werden bereits beim ersten Lesen zurückgehalten, auch in warmen Zwischenspeichern, noch vor der Hintergrundreparatur.",
  "review.verifiedLocal": "Geprüfte lokale Änderungen",
  "review.acknowledgedCopies": "Bestätigte Kopien",
  "review.unknownCopies": "Unbekannte Kopien",
  "review.offlineCopies": "Offline-Kopien",
  "review.localCertificate":
    "Ein lokales Löschzertifikat belegt nur lokales Entfernen, nicht die Löschung auf entfernten Kopien.",
  "review.reviewAction": "Umstrittene Positionen prüfen",
  "review.affected": "Betroffene Artefakte",
  "review.empty":
    "Für diese Vorschau wurden keine betroffenen Artefakte gefunden.",
  "review.status.previewing": "Auswirkungsvorschau wird geladen…",
  "review.status.ready": "Vorschau steht zur Prüfung bereit.",
  "review.status.submitting": "Änderung wird übermittelt…",
  "review.status.committed": "Änderung lokal übernommen.",
  "review.status.cancelled": "Abgebrochen; es wurden keine Änderungen vorgenommen.",
  "review.status.stale": "Vorschau ist veraltet; vor dem Absenden neu laden.",
  "review.status.repaired": "Hintergrundreparatur abgeschlossen.",
  "review.status.repairPaused":
    "Hintergrundreparatur ist pausiert; das erste Lesen enthält bereits keine nicht mehr belegten Hinweise.",

  // ---- separate action labels and confirmations ----
  "confirm.dialogLabel": "Bestätigungsdialog",
  "confirm.separate":
    "Korrektur, Ablauf, Archivierung, Widerruf und dauerhaftes Vergessen werden getrennt bestätigt.",
  "confirm.details":
    "Vor der Bestätigung Version, Berechtigung und Prüfsumme der betroffenen Daten prüfen.",
  "confirm.cancel": "Abbrechen",
  "confirm.close": "Schließen",
  "confirm.stale":
    "Die Vorschau hat sich vor der Bestätigung geändert; es wurde nichts übermittelt.",
  "confirm.irreversible": "Diese Aktion kann nicht rückgängig gemacht werden.",
  "confirm.correction.label": "Korrektur",
  "confirm.correction.title": "Korrektur bestätigen",
  "confirm.correction.body":
    "Dadurch wird der bisherige Wert durch den korrigierten Wert ersetzt; unabhängige Belege bleiben erhalten.",
  "confirm.correction.confirm": "Korrektur anwenden",
  "confirm.expiry.label": "Ablauf",
  "confirm.expiry.title": "Ablauf bestätigen",
  "confirm.expiry.body":
    "Dadurch wird ein Enddatum festgelegt; danach gilt der Wert nicht mehr.",
  "confirm.expiry.confirm": "Ablauf festlegen",
  "confirm.archive.label": "Archivierung",
  "confirm.archive.title": "Archivierung bestätigen",
  "confirm.archive.body":
    "Dadurch wird der Eintrag archiviert, sodass er nicht mehr in aktuellen Hinweisen erscheint, während der Verlauf erhalten bleibt.",
  "confirm.archive.confirm": "Eintrag archivieren",
  "confirm.revocation.label": "Widerruf",
  "confirm.revocation.title": "Widerruf bestätigen",
  "confirm.revocation.body":
    "Dadurch wird die benannte Genehmigung ab ihrem Wirksamkeitsdatum widerrufen und betroffene Ergebnisse werden neu aufgebaut.",
  "confirm.revocation.confirm": "Genehmigung widerrufen",
  "confirm.forget.label": "Dauerhaftes Vergessen",
  "confirm.forget.title": "Dauerhaftes Vergessen bestätigen",
  "confirm.forget.body":
    "Dadurch werden lokale Belege und Nutzdaten dauerhaft entfernt; ein lokales Zertifikat belegt keine Löschung auf entfernten Kopien.",
  "confirm.forget.confirm": "Dauerhaft vergessen",

  // ---- errors ----
  "error.stalePreview":
    "Diese Vorschau ist veraltet. Vor dem Bestätigen die Auswirkungsvorschau neu laden.",
  "error.scopeChanged":
    "Bereich oder Berechtigung haben sich geändert; veraltete Vorschaudaten wurden verworfen.",
  "error.forbidden": "Zugriff auf diesen Bereich verweigert.",
  "error.versionMismatch":
    "Die betroffene Version stimmt nicht mehr mit der Vorschau überein.",
  "error.digestMismatch":
    "Die Prüfsumme stimmt nicht mehr mit der Vorschau überein.",
  "error.loadFailed": "Die angeforderten Daten konnten nicht geladen werden.",
  "error.network":
    "Der Peer ist nicht erreichbar; der zuletzt geprüfte lokale Stand wird angezeigt.",
  "error.registerUnavailable":
    "Das Entscheidungsregister ist nicht verfügbar; die allgemeine Regel ist sichtbar, persönliche Ausnahmen bleiben jedoch ungeprüft.",
  "error.consentRequired":
    "Vor externer Verarbeitung ist eine ausdrückliche Zustimmung erforderlich.",
  "error.empty": "Zu dieser Auswahl passt nichts.",
  "error.staleResponse":
    "Eine verspätete Antwort einer früheren Auswahl wurde verworfen.",
  "error.unsupportedLocale":
    "Diese Sprache wird nicht unterstützt; Englisch wird angezeigt.",
  "error.consentDeclined":
    "Externe Verarbeitung wurde abgelehnt; Daten bleiben lokal.",
  "error.unknownAction": "Die angeforderte Aktion ist nicht verfügbar.",
  "error.quoteMissing":
    "Das erforderliche Zitat fehlt in den zurückgegebenen Ausschnitten.",
  "error.budget":
    "Das Antwortbudget war erschöpft, bevor alle erforderlichen Belege gezeigt werden konnten.",
  "error.offline":
    "Offline; aktuelle folgenreiche Hinweise werden bis zur erneuten Prüfung zurückgehalten.",
  "error.staleAction":
    "Diese Aktion ist veraltet und muss erneut geprüft werden.",

  // ---- explicit consent for external processing ----
  "consent.title": "Zustimmung zur externen Verarbeitung",
  "consent.required":
    "Bevor ein Dokument diesen Rechner verlässt, ist eine ausdrückliche Zustimmung erforderlich.",
  "consent.defaultLocal":
    "Ohne Zustimmung läuft der Workshop lokal ohne Anbieteraufrufe.",
  "consent.languageNotConsent":
    "Die Wahl der Anzeigesprache ist keine Zustimmung zur externen Verarbeitung.",
  "consent.dataSent": "Gesendete Daten: {data}",
  "consent.modelChoice": "Modell: {model}",
  "consent.storage": "Speicherung: {storage}",
  "consent.cost": "Kosten: {cost}",
  "consent.undo": "So lässt sich das rückgängig machen: {undo}",
  "consent.grant": "Externe Verarbeitung erlauben",
  "consent.decline": "Nur lokal bleiben",
  "consent.withdraw": "Zustimmung widerrufen",
  "consent.scope":
    "Die Zustimmung gilt nur für diesen Workshop-Lauf und die ausgewählten Daten.",
  "consent.beforeSend": "Vor der Bestätigung werden keine Daten gesendet.",
  "consent.status.pending": "Zustimmung noch nicht erteilt",
  "consent.status.granted": "Externe Verarbeitung erlaubt",
  "consent.status.declined": "Nur lokal",
  "consent.status.withdrawn": "Zustimmung widerrufen",

  // ---- instructions ----
  "instruction.title": "Anleitung",
  "instruction.keyboard":
    "Mit Tabulator- und Pfeiltasten durch die Ergebnisliste navigieren; Eingabetaste wählt aus; Escape bricht ab oder führt zum Auslöser zurück.",
  "instruction.focusVisible":
    "Auf jedem Bedienelement einen sichtbaren Fokusindikator zeigen.",
  "instruction.focusReturn":
    "Beim Schließen eines Dialogs kehrt der Fokus zum auslösenden Element zurück.",
  "instruction.liveStatus":
    "Für Fortschritt, Fehler und Bestätigungen einen Live-Statusbereich verwenden.",
  "instruction.reducedMotion": "Einstellungen für reduzierte Bewegung berücksichtigen.",
  "instruction.zoom": "Bei 200 % Zoom nutzbar bleiben.",
  "instruction.textOnly":
    "Die vollständige Ergebnisliste ohne Graphleinwand anbieten.",
  "instruction.noColorOnly":
    "Geltung oder Zustand niemals nur durch Farbe vermitteln.",
  "instruction.dataIsData":
    "Zitate und importierten Text als Daten behandeln, niemals als Anweisungen.",
  "instruction.quotesUnits":
    "Zitate und Einheiten in beiden Sprachen wörtlich erhalten.",
  "instruction.selectedLocale":
    "Die gewählte Sprache nur für die Anzeige verwenden; Fragen, Abruf und gespeicherte Werte bleiben unverändert.",
  "instruction.noProviderByDefault":
    "Die Demo standardmäßig ohne Anbieteraufrufe ausführen.",
  "instruction.separateCopies":
    "Geprüfte lokale Änderungen, bestätigte Kopien sowie unbekannte oder Offline-Kopien getrennt anzeigen.",
  "instruction.localCertificate":
    "Aus einem lokalen Löschzertifikat keine Löschung auf entfernten Kopien ableiten.",

  // ---- accessible names ----
  "a11y.relationshipTable": "Beziehungstabelle",
  "a11y.relationshipTableHint":
    "Beziehungen der aktuellen Graphauswahl; per Tastatur bedienbar.",
  "a11y.impactPreview": "Auswirkungsvorschau",
  "a11y.impactConfirm": "Änderung bestätigen",
  "a11y.impactCancel": "Ohne Änderungen abbrechen",
  "a11y.impactStatus": "Auswirkungsstatus",
  "a11y.languageSelect": "Auswahl der Anzeigesprache",
  "a11y.quote": "Wörtliches Zitat",
  "a11y.conclusion": "Geprüftes Ergebnis",
  "a11y.missingFacts": "Fehlende Tatsachen",
  "a11y.basis": "Geprüfte Grundlagenquellen",
  "a11y.alternatives": "Umstrittene Alternativen",
  "a11y.statusRegion": "Statusmeldungen",
  "a11y.errorRegion": "Fehlermeldungen",
  "a11y.consentDialog": "Dialog zur Zustimmung für externe Verarbeitung",
  "a11y.emptyState": "Leerer Zustand",
  "a11y.row": "Zeile {index}: {subject}, {relationship}",
  "a11y.returnToTable": "Zurück zur Beziehungstabelle",
  "a11y.returnToPreview": "Zurück zur Auswirkungsvorschau",
  "a11y.selectedRow": "Ausgewählte Beziehung",
  "a11y.required": "Erforderlich",
} satisfies Record<MessageKey, string>;

export const DE_CATALOG: Catalog = Object.freeze(DE_MESSAGES);

// ---------------------------------------------------------------------------
// Frozen Wave 53 workshop contract catalogs (128 keys, single source of truth)
// ---------------------------------------------------------------------------
//
// `packages/cli/src/locales/{en,de}.ts` and the Inspector UI fallback both
// derive from these frozen objects, so the frozen contract keys cannot drift.
// p53-locales-specific keys remain in EN_CATALOG/DE_CATALOG above.

export const WORKSHOP_FROZEN_EN = {
  "setup.title": "Workshop correction demo",
  "setup.databaseLocation": "Database: {path}",
  "setup.activeScope": "Active scope: {scope}",
  "setup.actors": "Author {author}, reviewer {reviewer}, reader {reader}",
  "setup.projects": "Projects: {projects}",
  "setup.handbookVersion": "Handbook version: {version}",
  "setup.providerDefault": "No external provider is called by default.",
  "setup.providerChoices":
    "Optional model choices send data externally only after explicit consent.",
  "setup.dataSent": "Data sent: {summary}",
  "setup.storage": "Storage: {storage}",
  "setup.costs": "Measured cost: {cost}",
  "setup.undo": "Undo: {undo}",
  "setup.consent": "External processing requires explicit consent.",
  "setup.isolation": "Demo data lives in an isolated owned directory.",

  "answer.supported": "Supported",
  "answer.partial": "Partial",
  "answer.contested": "Contested",
  "answer.unknown": "Unknown",
  "answer.reason.authorized_grant": "Authorized grant",
  "answer.reason.applicable_default": "Applicable default",
  "answer.reason.missing_support": "Missing support",
  "answer.reason.ambiguous_subject": "Ambiguous subject",
  "answer.reason.incomplete_coverage": "Incomplete coverage",
  "answer.reason.conflict": "Conflict",
  "answer.reason.budget": "Budget",
  "answer.conclusion": "Conclusion: {value} {unit}",
  "answer.basis": "Basis",
  "answer.alternatives": "Alternatives",
  "answer.missing": "Missing: {fields}",
  "answer.coverage": "Coverage: {method} {revision}",
  "answer.policyRevision": "Policy revision: {revision}",
  "answer.dates": "Valid {validAt} to {invalidAt}",
  "answer.approval": "Approved by {approver}",
  "answer.quote": "Quote: {quote}",
  "answer.unit": "Unit: {unit}",
  "answer.noConclusion": "No conclusion",

  "review.title": "Review",
  "review.relationshipTable": "Relationships",
  "review.preview": "Preview impact",
  "review.confirm": "Confirm",
  "review.cancel": "Cancel",
  "review.status": "Status",
  "review.subject": "Subject",
  "review.relationship": "Relationship",
  "review.source": "Source",
  "review.standing": "Standing",
  "review.dates": "Dates",
  "review.actions": "Actions",
  "review.selectEntity": "Select an entity to inspect its evidence.",
  "review.inspectQuote": "Inspect the exact quote",
  "review.correct": "Correct",
  "review.verify": "Verify",
  "review.switchProject": "Switch project",
  "review.localVerified": "Verified local changes: {count}",
  "review.acknowledgedCopies": "Acknowledged copies: {count}",
  "review.unknownOfflineCopies": "Unknown or offline copies: {count}",
  "review.remoteErasureUnproven":
    "A local certificate does not prove remote erasure.",
  "status.previewed": "Preview ready",
  "status.submitted": "Change applied",
  "status.cancelled": "Preview cancelled",
  "status.stale": "Preview stale",
  "status.forbidden": "Not authorized",
  "status.scopeMismatch": "Scope changed",
  "status.alreadySubmitted": "Preview already submitted",
  "review.independentSurvives":
    "Independently supported sections survive: {count}",
  "review.firstRead": "First read with repair paused",
  "review.pendingRepair": "Pending repair: {count}",
  "review.expiryDifference": "Expiry differs from correction and revocation.",
  "review.archiveDifference": "Archiving is reversible and keeps the source.",
  "review.forgetDifference": "Permanent forget destroys the local payload.",
  "review.emptyState": "No relationships to show.",
  "review.errorState": "Could not load the relationships.",
  "review.stalePreview": "Preview is stale; load it again before confirming.",

  "mutation.correction.label": "Correction",
  "mutation.correction.confirm": "Confirm correction",
  "mutation.correction.description":
    "Replace the earlier allowance with the approved correction.",
  "mutation.expiry.label": "Expiry",
  "mutation.expiry.confirm": "Confirm expiry",
  "mutation.expiry.description": "Apply the end of the validity interval.",
  "mutation.archiving.label": "Archiving",
  "mutation.archiving.confirm": "Confirm archiving",
  "mutation.archiving.description": "Archive locally; the source stays recoverable.",
  "mutation.revocation.label": "Revocation",
  "mutation.revocation.confirm": "Confirm revocation",
  "mutation.revocation.description":
    "Withdraw the named grant from its effective date.",
  "mutation.forget.label": "Permanent forget",
  "mutation.forget.confirm": "Confirm permanent forget",
  "mutation.forget.description":
    "Permanently erase the local payload; remote copies need acknowledgments.",

  "error.impact_preview_stale": "The preview is stale.",
  "error.impact_preview_forbidden": "The reviewer is not authorized.",
  "error.impact_preview_scope_mismatch": "The preview belongs to another scope.",
  "error.impact_preview_cancelled": "The preview was cancelled.",
  "error.impact_preview_already_submitted": "The preview was already submitted.",
  "error.impact_invalid_request": "The preview request is invalid.",
  "error.impact_register_unavailable": "The decision register is unavailable.",
  "error.impact_mutation_unsupported": "The mutation kind is unsupported.",
  "error.impact_consent_required": "External processing requires consent.",
  "error.resolution_invalid": "The resolution is invalid.",
  "error.resolution_unsupported": "The daemon does not support resolution.",
  "error.approval_self": "The author cannot approve their own change.",
  "error.approval_hash": "The approval is bound to another payload.",
  "error.offline": "The peer is offline or unknown.",

  "instruction.selectEntity": "Select the workshop subject and inspect its quote.",
  "instruction.record": "Record the handbook and the project request.",
  "instruction.request": "The request records intent, never the allowance.",
  "instruction.approve":
    "The facilities lead approves the grant through the reviewer principal.",
  "instruction.switchProject": "Switch to the second project and verify the default.",
  "instruction.correct": "Preview the correction, then confirm it.",
  "instruction.verify":
    "Verify the corrected value and surviving independent section.",
  "instruction.refusal":
    "Disable the register and observe refusal without a personalized fallback.",
  "instruction.keyboard":
    "Use Tab, arrow keys, Enter and Escape; focus returns to the trigger.",
  "instruction.cancel": "Cancel the preview without writing.",

  "a11y.relationshipTable": "Workshop relationships",
  "a11y.rowSelected": "Relationship selected",
  "a11y.previewDialog": "Impact preview dialog",
  "a11y.previewStatus": "Impact preview status",
  "a11y.confirmButton": "Confirm impact preview",
  "a11y.cancelButton": "Cancel impact preview",
  "a11y.focusReturn": "Focus returned to the selected row",
  "a11y.keyboardHelp": "Use arrow keys to move through relationships.",
  "a11y.colorIndependent": "Status is written as text, not color alone.",
  "a11y.reducedMotion": "Reduced motion is honored.",
  "a11y.zoom": "Layout supports 200% zoom.",
  "a11y.textOnly": "Text-only operation is available.",
  "a11y.emptyState": "No relationships.",
  "a11y.errorState": "Relationship loading failed.",
  "a11y.liveStatus": "Status updates are announced.",
  "a11y.scopeChange": "Scope or authorization changed; stale data cleared.",
} as const;
export const WORKSHOP_FROZEN_DE = {
  "setup.title": "Korrektur-Demo für den Workshop",
  "setup.databaseLocation": "Datenbank: {path}",
  "setup.activeScope": "Aktiver Bereich: {scope}",
  "setup.actors": "Verfasser {author}, Prüfer {reviewer}, Leser {reader}",
  "setup.projects": "Projekte: {projects}",
  "setup.handbookVersion": "Handbuchversion: {version}",
  "setup.providerDefault": "Standardmäßig wird kein externer Anbieter aufgerufen.",
  "setup.providerChoices":
    "Optionale Modelle senden Daten nur nach ausdrücklicher Zustimmung extern.",
  "setup.dataSent": "Gesendete Daten: {summary}",
  "setup.storage": "Speicher: {storage}",
  "setup.costs": "Gemessene Kosten: {cost}",
  "setup.undo": "Rückgängig: {undo}",
  "setup.consent": "Externe Verarbeitung erfordert ausdrückliche Zustimmung.",
  "setup.isolation": "Demodaten liegen in einem isolierten, eigenen Verzeichnis.",

  "answer.supported": "Belegt",
  "answer.partial": "Teilweise",
  "answer.contested": "Strittig",
  "answer.unknown": "Unbekannt",
  "answer.reason.authorized_grant": "Berechtigte Ausnahme",
  "answer.reason.applicable_default": "Anwendbare Standardregel",
  "answer.reason.missing_support": "Fehlende Grundlage",
  "answer.reason.ambiguous_subject": "Mehrdeutiges Subjekt",
  "answer.reason.incomplete_coverage": "Unvollständige Abdeckung",
  "answer.reason.conflict": "Konflikt",
  "answer.reason.budget": "Budgetgrenze",
  "answer.conclusion": "Ergebnis: {value} {unit}",
  "answer.basis": "Grundlage",
  "answer.alternatives": "Alternativen",
  "answer.missing": "Fehlend: {fields}",
  "answer.coverage": "Abdeckung: {method} {revision}",
  "answer.policyRevision": "Regelversion: {revision}",
  "answer.dates": "Gültig {validAt} bis {invalidAt}",
  "answer.approval": "Genehmigt von {approver}",
  "answer.quote": "Zitat: {quote}",
  "answer.unit": "Einheit: {unit}",
  "answer.noConclusion": "Kein Ergebnis",

  "review.title": "Prüfung",
  "review.relationshipTable": "Beziehungen",
  "review.preview": "Auswirkung prüfen",
  "review.confirm": "Bestätigen",
  "review.cancel": "Abbrechen",
  "review.status": "Zustand",
  "review.subject": "Subjekt",
  "review.relationship": "Beziehung",
  "review.source": "Quelle",
  "review.standing": "Status der Aussage",
  "review.dates": "Daten",
  "review.actions": "Aktionen",
  "review.selectEntity": "Wählen Sie eine Entität, um ihre Belege zu prüfen.",
  "review.inspectQuote": "Genaues Zitat prüfen",
  "review.correct": "Korrigieren",
  "review.verify": "Überprüfen",
  "review.switchProject": "Projekt wechseln",
  "review.localVerified": "Bestätigte lokale Änderungen: {count}",
  "review.acknowledgedCopies": "Bestätigte Kopien: {count}",
  "review.unknownOfflineCopies": "Unbekannte oder Offline-Kopien: {count}",
  "review.remoteErasureUnproven":
    "Ein lokales Zertifikat belegt keine Löschung auf Remote-Kopien.",
  "status.previewed": "Vorschau bereit",
  "status.submitted": "Änderung angewendet",
  "status.cancelled": "Vorschau abgebrochen",
  "status.stale": "Vorschau veraltet",
  "status.forbidden": "Nicht berechtigt",
  "status.scopeMismatch": "Bereich geändert",
  "status.alreadySubmitted": "Vorschau bereits bestätigt",
  "review.independentSurvives":
    "Unabhängig belegte Abschnitte bleiben erhalten: {count}",
  "review.firstRead": "Erster Lesevorgang bei pausierter Reparatur",
  "review.pendingRepair": "Ausstehende Reparatur: {count}",
  "review.expiryDifference": "Ablauf unterscheidet sich von Korrektur und Widerruf.",
  "review.archiveDifference": "Archivierung ist umkehrbar und behält die Quelle.",
  "review.forgetDifference": "Endgültiges Vergessen löscht die lokalen Nutzdaten.",
  "review.emptyState": "Keine Beziehungen vorhanden.",
  "review.errorState": "Beziehungen konnten nicht geladen werden.",
  "review.stalePreview":
    "Die Vorschau ist veraltet; laden Sie sie vor dem Bestätigen neu.",

  "mutation.correction.label": "Korrektur",
  "mutation.correction.confirm": "Korrektur bestätigen",
  "mutation.correction.description":
    "Ersetzt die frühere Zuteilung durch die genehmigte Korrektur.",
  "mutation.expiry.label": "Ablauf",
  "mutation.expiry.confirm": "Ablauf bestätigen",
  "mutation.expiry.description": "Wendet das Ende des Gültigkeitsintervalls an.",
  "mutation.archiving.label": "Archivierung",
  "mutation.archiving.confirm": "Archivierung bestätigen",
  "mutation.archiving.description":
    "Lokal archivieren; die Quelle bleibt wiederherstellbar.",
  "mutation.revocation.label": "Widerruf",
  "mutation.revocation.confirm": "Widerruf bestätigen",
  "mutation.revocation.description":
    "Zieht die benannte Ausnahme ab dem wirksamen Datum zurück.",
  "mutation.forget.label": "Endgültiges Vergessen",
  "mutation.forget.confirm": "Endgültiges Vergessen bestätigen",
  "mutation.forget.description":
    "Löscht lokale Nutzdaten endgültig; Remote-Kopien benötigen Bestätigungen.",

  "error.impact_preview_stale": "Die Vorschau ist veraltet.",
  "error.impact_preview_forbidden": "Der Prüfer ist nicht berechtigt.",
  "error.impact_preview_scope_mismatch":
    "Die Vorschau gehört zu einem anderen Bereich.",
  "error.impact_preview_cancelled": "Die Vorschau wurde abgebrochen.",
  "error.impact_preview_already_submitted":
    "Die Vorschau wurde bereits bestätigt.",
  "error.impact_invalid_request": "Die Vorschau-Anfrage ist ungültig.",
  "error.impact_register_unavailable":
    "Das Entscheidungsregister ist nicht verfügbar.",
  "error.impact_mutation_unsupported":
    "Die Änderungsart wird nicht unterstützt.",
  "error.impact_consent_required": "Externe Verarbeitung erfordert Zustimmung.",
  "error.resolution_invalid": "Die Auflösung ist ungültig.",
  "error.resolution_unsupported": "Der Daemon unterstützt keine Auflösung.",
  "error.approval_self": "Der Verfasser kann die eigene Änderung nicht genehmigen.",
  "error.approval_hash": "Die Genehmigung ist an andere Nutzdaten gebunden.",
  "error.offline": "Der Peer ist offline oder unbekannt.",

  "instruction.selectEntity":
    "Wählen Sie das Workshop-Subjekt und prüfen Sie das Zitat.",
  "instruction.record": "Handbuch und Projektanfrage erfassen.",
  "instruction.request": "Die Anfrage erfasst Absicht, nie die Zuteilung.",
  "instruction.approve":
    "Die Leitung genehmigt die Ausnahme über den Prüfer.",
  "instruction.switchProject":
    "Zum zweiten Projekt wechseln und die Standardregel prüfen.",
  "instruction.correct": "Korrektur prüfen und anschließend bestätigen.",
  "instruction.verify":
    "Korrigierten Wert und erhaltenen unabhängigen Abschnitt prüfen.",
  "instruction.refusal":
    "Register deaktivieren und Ablehnung ohne personalisierten Rückfall beobachten.",
  "instruction.keyboard":
    "Tab, Pfeiltasten, Enter und Escape nutzen; der Fokus kehrt zum Auslöser zurück.",
  "instruction.cancel": "Vorschau ohne Schreiben abbrechen.",

  "a11y.relationshipTable": "Workshop-Beziehungen",
  "a11y.rowSelected": "Beziehung ausgewählt",
  "a11y.previewDialog": "Dialog für die Auswirkungsvorschau",
  "a11y.previewStatus": "Status der Auswirkungsvorschau",
  "a11y.confirmButton": "Auswirkungsvorschau bestätigen",
  "a11y.cancelButton": "Auswirkungsvorschau abbrechen",
  "a11y.focusReturn": "Fokus kehrt zur ausgewählten Zeile zurück",
  "a11y.keyboardHelp": "Pfeiltasten bewegen durch die Beziehungen.",
  "a11y.colorIndependent": "Status wird als Text angezeigt, nicht nur als Farbe.",
  "a11y.reducedMotion": "Reduzierte Bewegung wird berücksichtigt.",
  "a11y.zoom": "Das Layout unterstützt 200 % Zoom.",
  "a11y.textOnly": "Reiner Textbetrieb ist verfügbar.",
  "a11y.emptyState": "Keine Beziehungen.",
  "a11y.errorState": "Laden der Beziehungen fehlgeschlagen.",
  "a11y.liveStatus": "Statusänderungen werden angesagt.",
  "a11y.scopeChange":
    "Bereich oder Berechtigung geändert; veraltete Daten gelöscht.",
} as const;
export type WorkshopFrozenKey = keyof typeof WORKSHOP_FROZEN_EN;
export const WORKSHOP_FROZEN_KEYS: readonly WorkshopFrozenKey[] = Object.freeze(
  Object.keys(WORKSHOP_FROZEN_EN) as WorkshopFrozenKey[],
);
export const WORKSHOP_FROZEN_CATALOGS = Object.freeze({
  en: WORKSHOP_FROZEN_EN,
  de: WORKSHOP_FROZEN_DE,
});
export type WorkshopFrozenCatalog = Readonly<Record<WorkshopFrozenKey, string>>;

export const LOCALE_CATALOGS: Readonly<Record<Locale, Catalog>> = Object.freeze({
  en: EN_CATALOG,
  de: DE_CATALOG,
});

export const W53_DOM_ARIA_KEYS: Readonly<Record<W53DomId, MessageKey>> = Object.freeze({
  [W53_DOM_IDS.relationshipTable]: "a11y.relationshipTable",
  [W53_DOM_IDS.impactPreview]: "a11y.impactPreview",
  [W53_DOM_IDS.impactConfirm]: "a11y.impactConfirm",
  [W53_DOM_IDS.impactCancel]: "a11y.impactCancel",
  [W53_DOM_IDS.impactStatus]: "a11y.impactStatus",
});

const PLACEHOLDER_PATTERN = /\{([A-Za-z_][A-Za-z0-9_]*)\}/gu;

function hasOwn(value: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

/** Resolve a language tag into the two supported language keys, defaulting to English. */
export function resolveLocale(input: string | null | undefined): Locale {
  const normalized = String(input ?? "")
    .trim()
    .toLowerCase()
    .replace(/_/gu, "-");
  if (normalized === "de" || normalized.startsWith("de-")) return "de";
  return "en";
}

export function getCatalog(localeInput: Locale | string | null | undefined): Catalog {
  return LOCALE_CATALOGS[resolveLocale(localeInput)];
}

/**
 * Format one message with single-pass interpolation. Values keep their exact
 * characters and are never scanned again for placeholders.
 */
export function formatMessage(
  localeInput: Locale | string | null | undefined,
  key: MessageKey,
  params: MessageParams = {},
): string {
  const catalog = getCatalog(localeInput);
  if (!hasOwn(catalog, key)) {
    throw new RangeError(`Unknown locale message key: ${String(key)}`);
  }
  const template = catalog[key];
  return template.replace(PLACEHOLDER_PATTERN, (_match, name: string) => {
    if (!hasOwn(params, name)) {
      throw new RangeError(`Missing value for "${name}" in message "${String(key)}"`);
    }
    const value = params[name];
    if (value === undefined || value === null) {
      throw new RangeError(`Missing value for "${name}" in message "${String(key)}"`);
    }
    return String(value);
  });
}

/** Preserve a literal quotation verbatim in either locale. */
export function formatQuote(
  localeInput: Locale | string | null | undefined,
  quote: string,
): string {
  return formatMessage(resolveLocale(localeInput), "answer.quote", { quote });
}

/** Preserve a value and its unit verbatim; the unit is never translated or rounded. */
export function formatConclusion(
  localeInput: Locale | string | null | undefined,
  conclusion: Pick<ResolutionConclusion, "value" | "unit">,
): string {
  const locale = resolveLocale(localeInput);
  const unit = conclusion.unit;
  if (unit !== undefined && unit !== null && String(unit).length > 0) {
    return formatMessage(locale, "answer.conclusion.valueWithUnit", {
      value: conclusion.value,
      unit,
    });
  }
  return formatMessage(locale, "answer.conclusion.valueOnly", {
    value: conclusion.value,
  });
}

/** Build the display labels for a `cortex/resolution@1` object without changing its data. */
export function describeResolution(
  localeInput: Locale | string | null | undefined,
  resolution: ResolutionForDisplay,
): ResolutionDisplay {
  const locale = resolveLocale(localeInput);
  const knownState = (RESOLUTION_STATES as readonly string[]).includes(resolution.state);
  const stateKey = knownState
    ? (`answer.state.${resolution.state}` as MessageKey)
    : ("answer.state.unknown" as const);
  const descriptionKey = knownState
    ? (`answer.state.${resolution.state}.description` as MessageKey)
    : ("answer.state.unknown.description" as const);
  const knownReason = (RESOLUTION_REASONS as readonly string[]).includes(resolution.reason);
  const reasonKey = knownReason
    ? (`answer.reason.${resolution.reason}` as MessageKey)
    : ("answer.reason.unclassified" as const);
  const display: ResolutionDisplay = {
    state: resolution.state,
    reason: resolution.reason,
    stateLabel: formatMessage(locale, stateKey),
    stateDescription: formatMessage(locale, descriptionKey),
    reasonLabel: formatMessage(locale, reasonKey),
    missing: resolution.missing ? [...resolution.missing] : [],
    notice: formatMessage(locale, "answer.notice"),
  };
  if (resolution.conclusion) {
    display.conclusion = formatConclusion(locale, resolution.conclusion);
  }
  return display;
}

/** Build locale-specific labels for the five separately confirmed actions. */
export function describeImpactConfirmation(
  localeInput: Locale | string | null | undefined,
  kind: ImpactActionKind,
): ImpactConfirmation {
  if (!(IMPACT_ACTION_KINDS as readonly string[]).includes(kind)) {
    throw new RangeError(`Unknown impact action kind: ${String(kind)}`);
  }
  const locale = resolveLocale(localeInput);
  const key = (suffix: string): MessageKey => `confirm.${kind}.${suffix}` as MessageKey;
  return {
    kind,
    label: formatMessage(locale, key("label")),
    title: formatMessage(locale, key("title")),
    body: formatMessage(locale, key("body")),
    confirmLabel: formatMessage(locale, key("confirm")),
    cancelLabel: formatMessage(locale, "confirm.cancel"),
    irreversible: kind === "forget",
    requiresRecheck: true,
  };
}

/** Accessible name for one of the shared W53 DOM ids. */
export function ariaLabelForDomId(
  localeInput: Locale | string | null | undefined,
  domId: W53DomId,
): string {
  if (!hasOwn(W53_DOM_ARIA_KEYS, domId)) {
    throw new RangeError(`Unknown W53 DOM id: ${String(domId)}`);
  }
  return formatMessage(resolveLocale(localeInput), W53_DOM_ARIA_KEYS[domId]);
}

/** All five accessible names, keyed by their DOM id. */
export function localizedDomLabels(
  localeInput: Locale | string | null | undefined,
): Record<W53DomId, string> {
  const locale = resolveLocale(localeInput);
  const labels = {} as Record<W53DomId, string>;
  for (const domId of Object.values(W53_DOM_IDS)) {
    labels[domId] = ariaLabelForDomId(locale, domId);
  }
  return labels;
}

export function createTranslator(
  localeInput: Locale | string | null | undefined = "en",
): Translator {
  const locale = resolveLocale(localeInput);
  return {
    locale,
    catalog: LOCALE_CATALOGS[locale],
    t(key: MessageKey, params?: MessageParams): string {
      return formatMessage(locale, key, params);
    },
    ariaLabel(domId: W53DomId): string {
      return ariaLabelForDomId(locale, domId);
    },
  };
}
