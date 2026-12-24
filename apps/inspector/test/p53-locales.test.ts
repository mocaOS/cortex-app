/**
 * Wave 53 — locale catalog parity for the workshop walkthrough.
 *
 * Exercises the English and German catalogs at their pure seams: visible
 * strings, accessible names, separate confirmations, errors, consent,
 * resolution states and verbatim quotation/unit preservation. Negative
 * controls mutate copies of the catalog so a broken parity check cannot pass
 * silently.
 */

import { describe, expect, test } from "bun:test";

import {
  DE_CATALOG,
  EN_CATALOG,
  IMPACT_ACTION_KINDS,
  LOCALE_CATALOGS,
  RESOLUTION_REASONS,
  RESOLUTION_SCHEMA,
  RESOLUTION_STATES,
  SUPPORTED_LOCALES,
  W53_DOM_ARIA_KEYS,
  W53_DOM_IDS,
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
  type Catalog,
  type ImpactActionKind,
  type Locale,
  type MessageKey,
  type ResolutionForDisplay,
  type ResolutionReason,
  type ResolutionState,
  type W53DomId,
} from "../src/p53-locales.ts";

// ---------------------------------------------------------------------------
// Independent parity helpers (not imported from the module under test)
// ---------------------------------------------------------------------------

const PLACEHOLDER_SOURCE = "\\{([A-Za-z_][A-Za-z0-9_]*)\\}";
const IDENTICAL_ALLOWED = new Set<string>([
  "answer.quote",
  "answer.conclusion.valueOnly",
  "answer.conclusion.valueWithUnit",
  "language.de",
]);

interface ParityProblem {
  key: string;
  kind:
    | "missing"
    | "extra"
    | "empty"
    | "malformed_template"
    | "placeholder_mismatch"
    | "untranslated";
}

function placeholdersOf(template: string): string[] {
  return Array.from(
    template.matchAll(new RegExp(PLACEHOLDER_SOURCE, "gu")),
    (match) => match[1]!,
  ).sort();
}

function hasMalformedBraces(template: string): boolean {
  return /[{}]/u.test(template.replace(new RegExp(PLACEHOLDER_SOURCE, "gu"), ""));
}

function parityProblems(
  en: Record<string, string>,
  de: Record<string, string>,
  allowedIdentical: ReadonlySet<string> = IDENTICAL_ALLOWED,
): ParityProblem[] {
  const problems: ParityProblem[] = [];
  const enKeys = Object.keys(en).sort();
  const deKeys = Object.keys(de).sort();
  for (const key of enKeys) {
    if (!(key in de)) problems.push({ key, kind: "missing" });
  }
  for (const key of deKeys) {
    if (!(key in en)) problems.push({ key, kind: "extra" });
  }
  for (const key of enKeys) {
    const enValue = en[key]!;
    const deValue = de[key];
    if (deValue === undefined) continue;
    if (!enValue.trim() || !deValue.trim()) {
      problems.push({ key, kind: "empty" });
      continue;
    }
    if (hasMalformedBraces(enValue) || hasMalformedBraces(deValue)) {
      problems.push({ key, kind: "malformed_template" });
      continue;
    }
    if (placeholdersOf(enValue).join("\u0000") !== placeholdersOf(deValue).join("\u0000")) {
      problems.push({ key, kind: "placeholder_mismatch" });
      continue;
    }
    const literal = enValue.replace(new RegExp(PLACEHOLDER_SOURCE, "gu"), "");
    const placeholderOnly = !/[A-Za-zÀ-ÿ]/u.test(literal);
    if (!placeholderOnly && !allowedIdentical.has(key) && enValue === deValue) {
      problems.push({ key, kind: "untranslated" });
    }
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Required catalog coverage
// ---------------------------------------------------------------------------

const REQUIRED_VISIBLE_KEYS = [
  "language.label",
  "language.en",
  "language.de",
  "language.displayOnly",
  "setup.title",
  "setup.subtitle",
  "setup.database",
  "setup.scope",
  "setup.project",
  "setup.principal",
  "setup.localDefault",
  "setup.cleanup",
  "setup.optionalModel",
  "setup.consentRequired",
  "answer.notice",
  "answer.conclusion",
  "answer.quotation",
  "answer.missing",
  "answer.basis",
  "answer.alternatives",
  "answer.dates",
  "answer.validAt",
  "answer.invalidAt",
  "answer.approval",
  "answer.coverage",
  "answer.policyRevision",
  "answer.nothingKnown",
  "answer.unverified",
  "answer.quoteUnchanged",
  "answer.rule",
  "answer.asOfValid",
  "answer.asOfRecorded",
  "table.title",
  "table.caption",
  "table.subject",
  "table.relationship",
  "table.source",
  "table.standing",
  "table.dates",
  "table.actions",
  "table.empty",
  "table.loading",
  "table.error",
  "table.selected",
  "table.selectedRow",
  "table.keyboard",
  "table.action.inspect",
  "table.action.review",
  "table.action.select",
  "table.scopeChanged",
  "table.discarded",
  "table.selectionCleared",
  "review.title",
  "review.preview",
  "review.readOnly",
  "review.previewDescription",
  "review.recheck",
  "review.retained",
  "review.withdrawn",
  "review.verifiedLocal",
  "review.acknowledgedCopies",
  "review.unknownCopies",
  "review.offlineCopies",
  "review.localCertificate",
  "review.reviewAction",
  "review.affected",
  "review.empty",
  "instruction.title",
  "instruction.keyboard",
  "instruction.focusVisible",
  "instruction.focusReturn",
  "instruction.liveStatus",
  "instruction.reducedMotion",
  "instruction.zoom",
  "instruction.textOnly",
  "instruction.noColorOnly",
  "instruction.dataIsData",
  "instruction.quotesUnits",
  "instruction.selectedLocale",
  "instruction.noProviderByDefault",
  "instruction.separateCopies",
  "instruction.localCertificate",
] as const;

const REQUIRED_STEP_KEYS = [
  "setup.step.record",
  "setup.step.inspectQuote",
  "setup.step.request",
  "setup.step.approve",
  "setup.step.switchProject",
  "setup.step.correct",
  "setup.step.verify",
  "setup.step.unavailable",
] as const;

const REQUIRED_REVIEW_STATUS_KEYS = [
  "review.status.previewing",
  "review.status.ready",
  "review.status.submitting",
  "review.status.committed",
  "review.status.cancelled",
  "review.status.stale",
  "review.status.repaired",
  "review.status.repairPaused",
] as const;

const REQUIRED_CONFIRM_KEYS = [
  "confirm.dialogLabel",
  "confirm.separate",
  "confirm.details",
  "confirm.cancel",
  "confirm.close",
  "confirm.stale",
  "confirm.irreversible",
] as const;

const REQUIRED_ERROR_KEYS = [
  "error.stalePreview",
  "error.scopeChanged",
  "error.forbidden",
  "error.versionMismatch",
  "error.digestMismatch",
  "error.loadFailed",
  "error.network",
  "error.registerUnavailable",
  "error.consentRequired",
  "error.empty",
  "error.staleResponse",
  "error.unsupportedLocale",
  "error.consentDeclined",
  "error.unknownAction",
  "error.quoteMissing",
  "error.budget",
  "error.offline",
  "error.staleAction",
] as const;

const REQUIRED_CONSENT_KEYS = [
  "consent.title",
  "consent.required",
  "consent.defaultLocal",
  "consent.languageNotConsent",
  "consent.dataSent",
  "consent.modelChoice",
  "consent.storage",
  "consent.cost",
  "consent.undo",
  "consent.grant",
  "consent.decline",
  "consent.withdraw",
  "consent.scope",
  "consent.beforeSend",
  "consent.status.pending",
  "consent.status.granted",
  "consent.status.declined",
  "consent.status.withdrawn",
] as const;

const REQUIRED_A11Y_KEYS = [
  ...Object.values(W53_DOM_ARIA_KEYS),
  "a11y.relationshipTableHint",
  "a11y.languageSelect",
  "a11y.quote",
  "a11y.conclusion",
  "a11y.missingFacts",
  "a11y.basis",
  "a11y.alternatives",
  "a11y.statusRegion",
  "a11y.errorRegion",
  "a11y.consentDialog",
  "a11y.emptyState",
  "a11y.row",
  "a11y.returnToTable",
  "a11y.returnToPreview",
  "a11y.selectedRow",
  "a11y.required",
] as const;

const TABLE_STANDINGS = [
  "proposed",
  "corroborated",
  "accepted",
  "contested",
  "superseded",
  "retracted",
] as const;

const LOCALES: readonly Locale[] = ["en", "de"];

// ---------------------------------------------------------------------------
// Catalog identity and parity
// ---------------------------------------------------------------------------

describe("p53 locales — catalogs and parity", () => {
  test("exposes only the en/de language keys and frozen catalogs", () => {
    expect(SUPPORTED_LOCALES).toEqual(["en", "de"]);
    expect(Object.keys(LOCALE_CATALOGS)).toEqual(["en", "de"]);
    expect(getCatalog("en")).toBe(EN_CATALOG);
    expect(getCatalog("de")).toBe(DE_CATALOG);
    expect(getCatalog("de-DE")).toBe(DE_CATALOG);
    expect(getCatalog("fr-FR")).toBe(EN_CATALOG);
    expect(Object.isFrozen(EN_CATALOG)).toBe(true);
    expect(Object.isFrozen(DE_CATALOG)).toBe(true);
    expect(Object.isFrozen(LOCALE_CATALOGS)).toBe(true);
  });

  test("English and German catalogs have identical keys, placeholders and no untranslated copies", () => {
    expect(parityProblems(EN_CATALOG as Record<string, string>, DE_CATALOG as Record<string, string>)).toEqual([]);
    expect(Object.keys(EN_CATALOG).sort()).toEqual(Object.keys(DE_CATALOG).sort());
    for (const key of Object.keys(EN_CATALOG) as MessageKey[]) {
      expect(EN_CATALOG[key].trim().length).toBeGreaterThan(0);
      expect(DE_CATALOG[key].trim().length).toBeGreaterThan(0);
      expect(hasMalformedBraces(EN_CATALOG[key])).toBe(false);
      expect(hasMalformedBraces(DE_CATALOG[key])).toBe(false);
      expect(placeholdersOf(DE_CATALOG[key])).toEqual(placeholdersOf(EN_CATALOG[key]));
    }
  });

  test("parity checker catches missing, extra, empty, malformed, placeholder-drift and untranslated entries", () => {
    const en = EN_CATALOG as Record<string, string>;
    const de = DE_CATALOG as Record<string, string>;
    expect(parityProblems(en, de)).toEqual([]);

    const missing = { ...de };
    delete missing["setup.title"];
    expect(parityProblems(en, missing)).toContainEqual({ key: "setup.title", kind: "missing" });

    const extra = { ...de, "setup.brandNew": "Neuer Eintrag" };
    expect(parityProblems(en, extra)).toContainEqual({ key: "setup.brandNew", kind: "extra" });

    const empty = { ...de, "setup.title": "   " };
    expect(parityProblems(en, empty)).toContainEqual({ key: "setup.title", kind: "empty" });

    const malformed = { ...de, "answer.quote": "{quote" };
    expect(parityProblems(en, malformed)).toContainEqual({ key: "answer.quote", kind: "malformed_template" });

    const drift = { ...de, "consent.dataSent": "Gesendete Daten: {data2}" };
    expect(parityProblems(en, drift)).toContainEqual({ key: "consent.dataSent", kind: "placeholder_mismatch" });

    const untranslated = { ...de, "setup.title": en["setup.title"]! };
    expect(parityProblems(en, untranslated)).toContainEqual({ key: "setup.title", kind: "untranslated" });

    const allowed = {
      ...de,
      "language.de": en["language.de"]!,
      "answer.quote": en["answer.quote"]!,
    };
    expect(parityProblems(en, allowed)).toEqual([]);
  });

  test("covers visible strings, accessible names, confirmations, errors, consent and resolution vocabulary", () => {
    const keys: string[] = [
      ...REQUIRED_VISIBLE_KEYS,
      ...REQUIRED_STEP_KEYS,
      ...REQUIRED_REVIEW_STATUS_KEYS,
      ...REQUIRED_CONFIRM_KEYS,
      ...REQUIRED_ERROR_KEYS,
      ...REQUIRED_CONSENT_KEYS,
      ...REQUIRED_A11Y_KEYS,
    ];
    for (const state of RESOLUTION_STATES) {
      keys.push(`answer.state.${state}`, `answer.state.${state}.description`);
    }
    for (const reason of RESOLUTION_REASONS) keys.push(`answer.reason.${reason}`);
    for (const standing of TABLE_STANDINGS) keys.push(`table.standing.${standing}`);
    for (const kind of IMPACT_ACTION_KINDS) {
      keys.push(
        `confirm.${kind}.label`,
        `confirm.${kind}.title`,
        `confirm.${kind}.body`,
        `confirm.${kind}.confirm`,
      );
    }
    keys.push("answer.reason.unclassified");
    for (const key of keys) {
      expect(typeof EN_CATALOG[key as MessageKey]).toBe("string");
      expect(typeof DE_CATALOG[key as MessageKey]).toBe("string");
      expect(EN_CATALOG[key as MessageKey]!.length).toBeGreaterThan(0);
      expect(DE_CATALOG[key as MessageKey]!.length).toBeGreaterThan(0);
    }
  });

  test("tags every resolved standing and consent status with a distinct text label", () => {
    for (const locale of LOCALES) {
      const standings = TABLE_STANDINGS.map((standing) =>
        formatMessage(locale, `table.standing.${standing}` as MessageKey),
      );
      expect(new Set(standings).size).toBe(TABLE_STANDINGS.length);
      const statuses = ["pending", "granted", "declined", "withdrawn"].map((status) =>
        formatMessage(locale, `consent.status.${status}` as MessageKey),
      );
      expect(new Set(statuses).size).toBe(4);
    }
  });

  test("names the spec's stale preview, unavailable register and missing quotation errors in both locales", () => {
    expect(formatMessage("en", "error.stalePreview")).toContain("out of date");
    expect(formatMessage("de", "error.stalePreview")).toContain("veraltet");
    expect(formatMessage("en", "error.registerUnavailable")).toContain("register is unavailable");
    expect(formatMessage("de", "error.registerUnavailable")).toContain(
      "Entscheidungsregister ist nicht verfügbar",
    );
    expect(formatMessage("en", "error.quoteMissing")).toContain("required quotation");
    expect(formatMessage("de", "error.quoteMissing")).toContain("erforderliche Zitat");
    expect(formatMessage("en", "confirm.stale")).toContain("nothing was submitted");
    expect(formatMessage("de", "confirm.stale")).toContain("nichts übermittelt");
  });
});

// ---------------------------------------------------------------------------
// Formatting: verbatim quotes, units and single-pass interpolation
// ---------------------------------------------------------------------------

describe("p53 locales — formatting and verbatim preservation", () => {
  test("preserves quotations, units, amounts and $ sequences in both locales", () => {
    const quotes = [
      'Runbook (EN): "Target RTO: 4 minutes."',
      "Runbook (DE): „Replikationsverzögerung unter 250 ms prüfen“ — 2,5 °C",
      "Use {value} hours and keep $& $1 exactly.",
    ];
    for (const locale of LOCALES) {
      for (const quote of quotes) {
        expect(formatQuote(locale, quote)).toBe(quote);
        expect(formatMessage(locale, "answer.quote", { quote })).toBe(quote);
      }
      expect(formatConclusion(locale, { value: "4", unit: "hours" })).toBe("4 hours");
      expect(formatConclusion(locale, { value: "4", unit: "Stunden" })).toBe("4 Stunden");
      expect(formatConclusion(locale, { value: "2,5", unit: "kg" })).toBe("2,5 kg");
      expect(formatConclusion(locale, { value: "90", unit: "°C" })).toBe("90 °C");
      expect(formatConclusion(locale, { value: "12", unit: "EUR" })).toBe("12 EUR");
      expect(formatConclusion(locale, { value: "6" })).toBe("6");
      expect(formatConclusion(locale, { value: "6", unit: "" })).toBe("6");
    }
    // Locale is display-only: the same conclusion renders identically.
    expect(formatConclusion("en", { value: "4", unit: "hours" })).toBe(
      formatConclusion("de", { value: "4", unit: "hours" }),
    );
  });

  test("interpolates in one pass and never rescans inserted values", () => {
    const params = Object.freeze({ data: "{model} $& and 4 hours" });
    expect(formatMessage("en", "consent.dataSent", params)).toBe(
      "Data sent: {model} $& and 4 hours",
    );
    expect(formatMessage("de", "consent.dataSent", params)).toBe(
      "Gesendete Daten: {model} $& and 4 hours",
    );
    expect(formatMessage("en", "consent.dataSent", { data: "x", extra: "ignored" })).toBe(
      "Data sent: x",
    );
  });

  test("resolves language tags and defaults unsupported locales to English", () => {
    expect(resolveLocale("en")).toBe("en");
    expect(resolveLocale("en-US")).toBe("en");
    expect(resolveLocale("de")).toBe("de");
    expect(resolveLocale("DE-de")).toBe("de");
    expect(resolveLocale("de_AT")).toBe("de");
    expect(resolveLocale("fr-FR")).toBe("en");
    expect(resolveLocale("")).toBe("en");
    expect(resolveLocale(null)).toBe("en");
    expect(resolveLocale(undefined)).toBe("en");
    expect(formatMessage("fr", "answer.notice")).toBe(EN_CATALOG["answer.notice"]);
  });

  test("rejects unknown keys and missing values while ignoring surplus parameters", () => {
    expect(() => formatMessage("en", "does.not.exist" as MessageKey)).toThrow(
      /Unknown locale message key/,
    );
    expect(() => formatMessage("de", "consent.dataSent", {})).toThrow(
      /Missing value for "data"/,
    );
    expect(() => formatMessage("en", "answer.quote", { quote: undefined as unknown as string })).toThrow(
      /Missing value for "quote"/,
    );
    expect(formatMessage("en", "answer.quote", { quote: "kept" })).toBe("kept");
  });

  test("every catalog template formats with all declared placeholder values", () => {
    for (const key of Object.keys(EN_CATALOG) as MessageKey[]) {
      const names = placeholdersOf(EN_CATALOG[key]);
      const params: Record<string, string> = {};
      for (const name of names) params[name] = `«${name}: 4 hours §$&»`;
      for (const locale of LOCALES) {
        const catalog: Catalog = getCatalog(locale);
        const result = formatMessage(locale, key, params);
        const expected = catalog[key].replace(
          new RegExp(PLACEHOLDER_SOURCE, "gu"),
          (_match, name: string) => params[name]!,
        );
        expect(result).toBe(expected);
        expect(result.includes("{")).toBe(false);
        expect(result.includes("}")).toBe(false);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Resolution schema, confirmations, consent and DOM accessible names
// ---------------------------------------------------------------------------

describe("p53 locales — resolution, confirmations, consent and DOM names", () => {
  test("describes every cortex/resolution@1 state and reason without changing the resolution", () => {
    expect(RESOLUTION_SCHEMA).toBe("cortex/resolution@1");
    expect(RESOLUTION_STATES).toEqual(["supported", "partial", "contested", "unknown"]);
    expect(RESOLUTION_REASONS).toEqual([
      "authorized_grant",
      "applicable_default",
      "missing_support",
      "ambiguous_subject",
      "incomplete_coverage",
      "conflict",
      "budget",
    ]);

    const conclusion = Object.freeze({
      value: "4",
      unit: "hours",
      validAt: 1766422800000,
      invalidAt: 1767027600000,
    });
    const missing = Object.freeze(["approval.receipt"]);
    const resolution: ResolutionForDisplay = Object.freeze({
      schema: RESOLUTION_SCHEMA,
      state: "supported",
      reason: "authorized_grant",
      conclusion,
      missing,
    });

    const en = describeResolution("en", resolution);
    expect(en).toEqual({
      state: "supported",
      reason: "authorized_grant",
      stateLabel: "Supported",
      stateDescription: EN_CATALOG["answer.state.supported.description"],
      reasonLabel: "Authorized grant",
      conclusion: "4 hours",
      missing: ["approval.receipt"],
      notice: "Information only — not an instruction.",
    });

    const de = describeResolution("de-DE", resolution);
    expect(de.stateLabel).toBe("Belegt");
    expect(de.stateDescription).toBe(DE_CATALOG["answer.state.supported.description"]);
    expect(de.reasonLabel).toBe("Berechtigte Ausnahme");
    expect(de.conclusion).toBe("4 hours");
    expect(de.missing).toEqual(["approval.receipt"]);
    expect(de.notice).toBe("Nur Information – keine Anweisung.");

    // Returned arrays are copies and the input resolution is untouched.
    en.missing.push("mutated");
    expect(resolution.missing).toEqual(["approval.receipt"]);
    expect(resolution.conclusion?.value).toBe("4");
    expect(resolution.conclusion?.unit).toBe("hours");

    const germanUnit = describeResolution("de", {
      schema: RESOLUTION_SCHEMA,
      state: "supported",
      reason: "applicable_default",
      conclusion: { value: "2,5", unit: "Stunden" },
    });
    expect(germanUnit.conclusion).toBe("2,5 Stunden");

    for (const locale of LOCALES) {
      const catalog: Catalog = getCatalog(locale);
      for (const state of RESOLUTION_STATES) {
        const display = describeResolution(locale, {
          schema: RESOLUTION_SCHEMA,
          state: state as ResolutionState,
          reason: "applicable_default",
        });
        expect(display.stateLabel).toBe(catalog[`answer.state.${state}` as MessageKey]);
        expect(display.stateDescription).toBe(
          catalog[`answer.state.${state}.description` as MessageKey],
        );
      }
      for (const reason of RESOLUTION_REASONS) {
        const display = describeResolution(locale, {
          schema: RESOLUTION_SCHEMA,
          state: "partial",
          reason: reason as ResolutionReason,
        });
        expect(display.reasonLabel).toBe(catalog[`answer.reason.${reason}` as MessageKey]);
      }
    }

    const partial = describeResolution("de", {
      schema: RESOLUTION_SCHEMA,
      state: "partial",
      reason: "missing_support",
      missing: ["coverage"],
    });
    expect(partial.conclusion).toBeUndefined();
    expect(partial.stateLabel).toBe("Teilweise");
    expect(partial.reasonLabel).toBe("Fehlende Grundlage");
    expect(partial.missing).toEqual(["coverage"]);

    const odd = describeResolution("en", {
      schema: RESOLUTION_SCHEMA,
      state: "future_state" as ResolutionState,
      reason: "future_reason" as ResolutionReason,
    });
    expect(odd.stateLabel).toBe("Unknown");
    expect(odd.stateDescription).toBe(EN_CATALOG["answer.state.unknown.description"]);
    expect(odd.reasonLabel).toBe("Unclassified reason");
  });

  test("separates correction, expiry, archiving, revocation and permanent forget confirmations", () => {
    for (const locale of LOCALES) {
      const confirmations = IMPACT_ACTION_KINDS.map((kind) =>
        describeImpactConfirmation(locale, kind),
      );
      expect(new Set(confirmations.map((item) => item.label)).size).toBe(5);
      expect(new Set(confirmations.map((item) => item.title)).size).toBe(5);
      expect(new Set(confirmations.map((item) => item.body)).size).toBe(5);
      expect(new Set(confirmations.map((item) => item.confirmLabel)).size).toBe(5);
      for (const item of confirmations) {
        expect(item.cancelLabel).toBe(formatMessage(locale, "confirm.cancel"));
        expect(item.irreversible).toBe(item.kind === "forget");
        expect(item.requiresRecheck).toBe(true);
        expect(item.label).toBe(formatMessage(locale, `confirm.${item.kind}.label` as MessageKey));
        expect(item.title).toBe(formatMessage(locale, `confirm.${item.kind}.title` as MessageKey));
        expect(item.body).toBe(formatMessage(locale, `confirm.${item.kind}.body` as MessageKey));
        expect(item.confirmLabel).toBe(
          formatMessage(locale, `confirm.${item.kind}.confirm` as MessageKey),
        );
      }
      const forget = confirmations.find((item) => item.kind === "forget")!;
      expect(forget.body).toContain(
        locale === "en"
          ? "a local certificate does not prove remote erasure"
          : "ein lokales Zertifikat belegt keine Löschung auf entfernten Kopien",
      );
    }
    expect(describeImpactConfirmation("en", "correction").label).not.toBe(
      describeImpactConfirmation("de", "correction").label,
    );
    expect(() => describeImpactConfirmation("en", "delete" as ImpactActionKind)).toThrow(
      /Unknown impact action kind/,
    );
  });

  test("explicit consent renders data, model, storage, cost and undo values verbatim", () => {
    const values = {
      data: "handbook.md, request.json (2 files, 4.2 kB)",
      model: "org/model-v1 (zero-key off)",
      storage: "local temp: /tmp/run-1 (7 days)",
      cost: "0.12 USD per 1,000 tokens; 2,5 EUR cap",
      undo: "revoke consent, then delete only the workshop directory",
    };
    const formatting: Record<keyof typeof values, [MessageKey, string]> = {
      data: ["consent.dataSent", "data"],
      model: ["consent.modelChoice", "model"],
      storage: ["consent.storage", "storage"],
      cost: ["consent.cost", "cost"],
      undo: ["consent.undo", "undo"],
    };
    for (const locale of LOCALES) {
      for (const field of Object.keys(values) as (keyof typeof values)[]) {
        const [key, param] = formatting[field];
        const rendered = formatMessage(locale, key, { [param]: values[field] });
        expect(rendered).toContain(values[field]);
      }
      expect(formatMessage(locale, "consent.required")).toBe(
        getCatalog(locale)["consent.required"],
      );
    }
    expect(formatMessage("en", "consent.required")).toContain("Explicit consent");
    expect(formatMessage("de", "consent.required")).toContain("ausdrückliche Zustimmung");
    expect(formatMessage("en", "consent.languageNotConsent")).toContain("not consent");
    expect(formatMessage("de", "consent.languageNotConsent")).toContain("keine Zustimmung");
  });

  test("maps the five shared W53 DOM ids to localized accessible names", () => {
    expect(W53_DOM_IDS).toEqual({
      relationshipTable: "relationship-table",
      impactPreview: "impact-preview",
      impactConfirm: "impact-confirm",
      impactCancel: "impact-cancel",
      impactStatus: "impact-status",
    });
    const expectedIds = [
      "relationship-table",
      "impact-preview",
      "impact-confirm",
      "impact-cancel",
      "impact-status",
    ] as const;
    expect(Object.values(W53_DOM_IDS).sort()).toEqual([...expectedIds].sort());
    expect(Object.keys(W53_DOM_ARIA_KEYS).sort()).toEqual([...expectedIds].sort());

    for (const locale of LOCALES) {
      const labels = localizedDomLabels(locale);
      expect(Object.keys(labels).sort()).toEqual([...expectedIds].sort());
      for (const id of expectedIds) {
        const key = W53_DOM_ARIA_KEYS[id];
        expect(labels[id]).toBe(formatMessage(locale, key));
        expect(labels[id].trim().length).toBeGreaterThan(0);
        expect(ariaLabelForDomId(locale, id)).toBe(labels[id]);
      }
      expect(new Set(Object.values(labels)).size).toBe(expectedIds.length);
      const snapshot = localizedDomLabels(locale);
      snapshot[W53_DOM_IDS.impactStatus] = "mutated";
      expect(localizedDomLabels(locale)[W53_DOM_IDS.impactStatus]).toBe(
        labels[W53_DOM_IDS.impactStatus]!,
      );
    }
    for (const id of expectedIds) {
      expect(ariaLabelForDomId("en", id)).not.toBe(ariaLabelForDomId("de", id));
    }
    expect(() => ariaLabelForDomId("en", "unknown-id" as W53DomId)).toThrow(
      /Unknown W53 DOM id/,
    );
  });

  test("createTranslator ties a normalized locale to its catalog and accessible names", () => {
    const de = createTranslator("de_AT");
    expect(de.locale).toBe("de");
    expect(de.catalog).toBe(DE_CATALOG);
    expect(de.t("table.subject")).toBe("Subjekt");
    expect(de.t("consent.dataSent", { data: "2 files" })).toBe("Gesendete Daten: 2 files");
    expect(de.ariaLabel("relationship-table")).toBe(DE_CATALOG["a11y.relationshipTable"]);

    const fallback = createTranslator("fr");
    expect(fallback.locale).toBe("en");
    expect(fallback.catalog).toBe(EN_CATALOG);
    expect(fallback.t("table.subject")).toBe("Subject");
    expect(createTranslator().locale).toBe("en");
  });
});
