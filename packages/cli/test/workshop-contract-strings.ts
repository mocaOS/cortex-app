/**
 * Wave 53 workshop contract — frozen English/German display catalog.
 *
 * The selected locale is display-only: it never changes resolution states,
 * values, units, quotes or standing. Literal source quotes and units travel
 * through `{quote}` / `{unit}` placeholders unchanged.
 *
 * Part of the test-only `workshop-contract*` fixture oracle (a15 → freeze53)
 * under `packages/cli/test/`. No product module imports this file yet;
 * downstream W53 nodes read the contract fixture module.
 */

export const WORKSHOP_LOCALES = ["en", "de"] as const;
export type WorkshopLocale = (typeof WORKSHOP_LOCALES)[number];

const EN = {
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

export type WorkshopLocaleKey = keyof typeof EN;

const DE: Record<WorkshopLocaleKey, string> = {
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
};

export const WORKSHOP_STRINGS: Record<WorkshopLocale, Record<WorkshopLocaleKey, string>> = {
  en: EN,
  de: DE,
};

export const WORKSHOP_LOCALE_KEYS: readonly WorkshopLocaleKey[] = Object.keys(
  EN,
) as WorkshopLocaleKey[];

const PLACEHOLDER = /\{([A-Za-z0-9_]+)\}/gu;
const LITERAL_SOURCE_KEYS: readonly WorkshopLocaleKey[] = [
  "answer.quote",
  "answer.unit",
  "answer.conclusion",
];

function placeholders(value: string): string[] {
  const names = new Set<string>();
  for (const match of value.matchAll(PLACEHOLDER)) names.add(match[1] ?? "");
  return [...names].sort();
}

/** Replace display placeholders; inserted values are never translated. */
export function translateWorkshop(
  locale: WorkshopLocale,
  key: WorkshopLocaleKey,
  params: Record<string, string | number> = {},
): string {
  const template = WORKSHOP_STRINGS[locale][key];
  if (typeof template !== "string") throw new Error(`missing locale key ${locale}:${key}`);
  return template.replace(PLACEHOLDER, (whole, name: string) => {
    if (!(name in params)) return whole;
    return String(params[name]);
  });
}

export interface LocaleCatalogProblem {
  code:
    | "locale.key_missing"
    | "locale.empty_string"
    | "locale.placeholder_mismatch"
    | "locale.duplicate_translation";
  locale?: WorkshopLocale;
  key?: string;
  detail: string;
}

/**
 * Check the frozen catalog. Passing a partial/edited catalog is supported so
 * tests can prove a missing key, empty string or placeholder mismatch fails.
 */
export function validateWorkshopLocaleCatalog(
  catalogs: Partial<Record<WorkshopLocale, Record<string, string>>> = WORKSHOP_STRINGS,
): LocaleCatalogProblem[] {
  const problems: LocaleCatalogProblem[] = [];
  const reference = catalogs.en;
  if (!reference) return [{ code: "locale.key_missing", detail: "missing en catalog" }];
  for (const locale of WORKSHOP_LOCALES) {
    const catalog = catalogs[locale];
    if (!catalog) {
      problems.push({ code: "locale.key_missing", locale, detail: `missing ${locale} catalog` });
      continue;
    }
    for (const [key, value] of Object.entries(reference)) {
      const translated = catalog[key];
      if (typeof translated !== "string") {
        problems.push({
          code: "locale.key_missing",
          locale,
          key,
          detail: `${locale} is missing ${key}`,
        });
        continue;
      }
      if (translated.trim().length === 0) {
        problems.push({
          code: "locale.empty_string",
          locale,
          key,
          detail: `${locale}:${key} is empty`,
        });
      }
      const expected = placeholders(value).join(",");
      const actual = placeholders(translated).join(",");
      if (expected !== actual) {
        problems.push({
          code: "locale.placeholder_mismatch",
          locale,
          key,
          detail: `${locale}:${key} placeholders ${actual} != en ${expected}`,
        });
      }
    }
    for (const key of Object.keys(catalog)) {
      if (!(key in reference)) {
        problems.push({
          code: "locale.key_missing",
          locale,
          key,
          detail: `${locale} has unknown key ${key}`,
        });
      }
    }
  }
  for (const key of WORKSHOP_LOCALE_KEYS) {
    if (catalogs.en?.[key] === catalogs.de?.[key]) {
      problems.push({
        code: "locale.duplicate_translation",
        key,
        detail: `en and de are identical for ${key}`,
      });
    }
  }
  return problems;
}

/** Literal source spans and units must survive interpolation in both locales. */
export function assertLiteralQuoteAndUnit(
  locale: WorkshopLocale,
  quote: string,
  unit: string,
): { quote: string; unit: string; conclusion: string } {
  const translated = {
    quote: translateWorkshop(locale, "answer.quote", { quote }),
    unit: translateWorkshop(locale, "answer.unit", { unit }),
    conclusion: translateWorkshop(locale, "answer.conclusion", {
      value: "4",
      unit,
    }),
  };
  if (!translated.quote.includes(quote) || !translated.unit.includes(unit)) {
    throw new Error(`literal quote/unit changed in ${locale}`);
  }
  return translated;
}

export { LITERAL_SOURCE_KEYS };
