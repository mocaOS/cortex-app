/**
 * Wave 53 §5 — CLI showcase locale catalog overlay.
 *
 * Runtime display strings come from the shared Inspector catalog
 * (`apps/inspector/src/p53-locales.ts`) wherever a key exists there. The two
 * new catalog files (`en.ts`, `de.ts`) cover the remaining frozen contract
 * keys and the handful of CLI-only setup lines, so no source quote or unit is
 * ever translated. Locale selection only chooses labels; resolution values,
 * quotes, states and stored bytes stay untouched.
 */

import {
  EN_CATALOG,
  DE_CATALOG,
  LOCALE_CATALOGS,
  ariaLabelForDomId,
  describeImpactConfirmation,
  describeResolution,
  formatConclusion,
  formatMessage,
  formatQuote,
  resolveLocale,
  WORKSHOP_FROZEN_CATALOGS,
  type Catalog,
  type ImpactActionKind,
  type ImpactConfirmation,
  type Locale,
  type MessageKey,
  type ResolutionForDisplay,
  type W53DomId,
} from "@mocaos/cortex-inspector";
import { WORKSHOP_CLI_EN } from "./en.ts";
import { WORKSHOP_CLI_DE } from "./de.ts";

export type WorkshopCliKey = keyof typeof WORKSHOP_CLI_EN;
export type WorkshopCliCatalog = Record<WorkshopCliKey, string>;
export type WorkshopMessageKey = MessageKey | WorkshopCliKey;
export type WorkshopMessageParams = Readonly<Record<string, string | number>>;

export const WORKSHOP_CLI_CATALOGS: Readonly<Record<Locale, WorkshopCliCatalog>> = Object.freeze({
  en: WORKSHOP_CLI_EN,
  de: WORKSHOP_CLI_DE,
});

export const WORKSHOP_CLI_KEYS: readonly WorkshopCliKey[] = Object.freeze(
  Object.keys(WORKSHOP_CLI_EN) as WorkshopCliKey[],
);

function hasOwn(value: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

export function isWorkshopCliKey(key: string): key is WorkshopCliKey {
  return hasOwn(WORKSHOP_CLI_EN, key);
}

const PLACEHOLDER_PATTERN = /\{([A-Za-z_][A-Za-z0-9_]*)\}/gu;

function formatCli(locale: Locale, key: WorkshopCliKey, params: WorkshopMessageParams = {}): string {
  const template = WORKSHOP_CLI_CATALOGS[locale][key];
  return template.replace(PLACEHOLDER_PATTERN, (_match, name: string) => {
    if (!hasOwn(params, name)) {
      throw new RangeError(`Missing value for "${name}" in message "${key}"`);
    }
    const value = params[name];
    if (value === undefined || value === null) {
      throw new RangeError(`Missing value for "${name}" in message "${key}"`);
    }
    return String(value);
  });
}

/** Translate either a shared Inspector key or a CLI catalog key. */
export function workshopMessage(
  localeInput: Locale | string | null | undefined,
  key: WorkshopMessageKey,
  params: WorkshopMessageParams = {},
): string {
  const locale = resolveLocale(localeInput);
  if (isWorkshopCliKey(key)) return formatCli(locale, key, params);
  return formatMessage(locale, key as MessageKey, params);
}

export function getWorkshopCliCatalog(
  localeInput: Locale | string | null | undefined,
): WorkshopCliCatalog {
  return WORKSHOP_CLI_CATALOGS[resolveLocale(localeInput)];
}

/** Effective visible catalog for one locale: shared Inspector keys plus CLI keys. */
export function getEffectiveWorkshopCatalog(
  localeInput: Locale | string | null | undefined,
): Record<string, string> {
  const locale = resolveLocale(localeInput);
  return {
    ...(LOCALE_CATALOGS[locale] as Catalog),
    ...WORKSHOP_CLI_CATALOGS[locale],
    ...(WORKSHOP_FROZEN_CATALOGS[locale] as Record<string, string>),
  };
}

/** Effective contract key coverage in both locales (used by tests and CLI). */
export function workshopCatalogKeys(): string[] {
  return Object.keys(getEffectiveWorkshopCatalog("en")).sort();
}

export interface WorkshopCliCatalogProblem {
  code:
    | "locale.key_missing"
    | "locale.empty_string"
    | "locale.malformed_template"
    | "locale.placeholder_mismatch"
    | "locale.duplicate_translation";
  locale?: Locale;
  key?: string;
  detail: string;
}

function placeholdersOf(template: string): string[] {
  const names = new Set<string>();
  for (const match of template.matchAll(PLACEHOLDER_PATTERN)) names.add(match[1] ?? "");
  return [...names].sort();
}

function hasMalformedBraces(template: string): boolean {
  return /[{}]/u.test(template.replace(PLACEHOLDER_PATTERN, ""));
}

/** Validate the CLI overlay alone; partial/edited copies prove failure controls. */
export function validateWorkshopCliCatalog(
  catalogs: Partial<Record<Locale, Record<string, string>>> = WORKSHOP_CLI_CATALOGS,
): WorkshopCliCatalogProblem[] {
  const problems: WorkshopCliCatalogProblem[] = [];
  const reference = catalogs.en;
  if (!reference) {
    return [{ code: "locale.key_missing", detail: "missing en catalog" }];
  }
  for (const locale of ["en", "de"] as const) {
    const catalog = catalogs[locale];
    if (!catalog) {
      problems.push({ code: "locale.key_missing", locale, detail: `missing ${locale} catalog` });
      continue;
    }
    for (const key of Object.keys(reference)) {
      const value = catalog[key];
      if (typeof value !== "string") {
        problems.push({
          code: "locale.key_missing",
          locale,
          key,
          detail: `${locale} is missing ${key}`,
        });
        continue;
      }
      if (value.trim().length === 0) {
        problems.push({
          code: "locale.empty_string",
          locale,
          key,
          detail: `${locale}:${key} is empty`,
        });
        continue;
      }
      if (hasMalformedBraces(reference[key]!) || hasMalformedBraces(value)) {
        problems.push({
          code: "locale.malformed_template",
          locale,
          key,
          detail: `${locale}:${key} has malformed braces`,
        });
        continue;
      }
      const expected = placeholdersOf(reference[key]!).join(",");
      const actual = placeholdersOf(value).join(",");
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
      if (!hasOwn(reference, key)) {
        problems.push({
          code: "locale.key_missing",
          locale,
          key,
          detail: `${locale} has unknown key ${key}`,
        });
      }
    }
  }
  if (catalogs.en && catalogs.de) {
    for (const key of Object.keys(catalogs.en)) {
      const enValue = catalogs.en[key];
      const deValue = catalogs.de[key];
      if (typeof enValue !== "string" || typeof deValue !== "string") continue;
      const literal = enValue.replace(PLACEHOLDER_PATTERN, "");
      const placeholderOnly = !/[A-Za-zÀ-ÿ]/u.test(literal);
      if (!placeholderOnly && enValue === deValue) {
        problems.push({
          code: "locale.duplicate_translation",
          key,
          detail: `en and de are identical for ${key}`,
        });
      }
    }
  }
  return problems;
}

export interface WorkshopTranslator {
  readonly locale: Locale;
  readonly catalog: WorkshopCliCatalog;
  readonly baseCatalog: Catalog;
  t(key: WorkshopMessageKey, params?: WorkshopMessageParams): string;
  ariaLabel(domId: W53DomId): string;
  quote(quote: string): string;
  conclusion(conclusion: { value: string; unit?: string }): string;
  describeResolution(resolution: ResolutionForDisplay): ReturnType<typeof describeResolution>;
  impactConfirmation(kind: ImpactActionKind): ImpactConfirmation;
}

export function createWorkshopTranslator(
  localeInput: Locale | string | null | undefined = "en",
): WorkshopTranslator {
  const locale = resolveLocale(localeInput);
  return {
    locale,
    catalog: WORKSHOP_CLI_CATALOGS[locale],
    baseCatalog: locale === "de" ? DE_CATALOG : EN_CATALOG,
    t(key: WorkshopMessageKey, params: WorkshopMessageParams = {}): string {
      return workshopMessage(locale, key, params);
    },
    ariaLabel(domId: W53DomId): string {
      return ariaLabelForDomId(locale, domId);
    },
    quote(quote: string): string {
      return formatQuote(locale, quote);
    },
    conclusion(conclusion: { value: string; unit?: string }): string {
      return formatConclusion(locale, conclusion);
    },
    describeResolution(resolution: ResolutionForDisplay) {
      return describeResolution(locale, resolution);
    },
    impactConfirmation(kind: ImpactActionKind): ImpactConfirmation {
      return describeImpactConfirmation(locale, kind);
    },
  };
}

export {
  EN_CATALOG,
  DE_CATALOG,
  LOCALE_CATALOGS,
  resolveLocale,
  type Catalog,
  type ImpactActionKind,
  type ImpactConfirmation,
  type Locale,
  type MessageKey,
  type ResolutionForDisplay,
  type W53DomId,
};
