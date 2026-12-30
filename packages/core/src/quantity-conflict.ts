/**
 * Exact rational unit / numeric conflict detection (Wave 105 lane 4).
 *
 * Pure, deterministic, zero-LLM. Quantities are parsed into exact bigint
 * rationals and normalized to a base unit (seconds for time, bytes for data,
 * percent for %, exact ISO currency code for currency). Quantities are only
 * compared when subject, attribute, scope, context and half-open validity
 * intervals are compatible; every other pair is an explicit `gap`.
 */

export interface Rational {
  num: bigint;
  den: bigint;
}

export type QuantityDimension =
  | "time"
  | "data"
  | "percent"
  | "currency"
  | "length"
  | "mass"
  | "count";

export interface ParsedQuantity {
  raw: string;
  start: number;
  end: number;
  dimension: QuantityDimension;
  unit: string;
  baseUnit: string;
  unitLabel: string;
  low: Rational | null;
  high: Rational | null;
  lowInclusive: boolean;
  highInclusive: boolean;
  polarity: "positive" | "negative";
}

export interface QuantityClaim {
  text: string;
  subject?: string;
  attribute?: string;
  scopeId?: string;
  contextKey?: string;
  validAt?: number;
  invalidAt?: number;
  quantities: ParsedQuantity[];
}

export type QuantityRelation =
  | "not_applicable"
  | "equivalent"
  | "compatible"
  | "contested"
  | "gap";

interface UnitSpec {
  dimension: QuantityDimension;
  baseUnit: string;
  factor: Rational;
  unitLabel?: string;
}

const ONE: Rational = { num: 1n, den: 1n };

function absBig(value: bigint): bigint {
  return value < 0n ? -value : value;
}

function gcdBig(a: bigint, b: bigint): bigint {
  let left = absBig(a);
  let right = absBig(b);
  while (right !== 0n) {
    const next = left % right;
    left = right;
    right = next;
  }
  return left === 0n ? 1n : left;
}

export function makeRational(num: bigint, den: bigint = 1n): Rational {
  if (den === 0n) throw new Error("rational denominator must be non-zero");
  let n = num;
  let d = den;
  if (d < 0n) {
    n = -n;
    d = -d;
  }
  const factor = gcdBig(n, d);
  return { num: n / factor, den: d / factor };
}

function multiplyRational(left: Rational, right: Rational): Rational {
  return makeRational(left.num * right.num, left.den * right.den);
}

function compareRational(left: Rational, right: Rational): number {
  const a = left.num * right.den;
  const b = right.num * left.den;
  return a < b ? -1 : a > b ? 1 : 0;
}

function rationalEqual(left: Rational, right: Rational): boolean {
  return left.num === right.num && left.den === right.den;
}

export function parseRationalValue(raw: string): Rational | null {
  const text = String(raw ?? "").trim();
  if (!/^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:[.,]\d+)?$/u.test(text)) return null;
  const negative = text.startsWith("-");
  let body = text.replace(/^[+-]/u, "");
  if (/^\d{1,3}(?:,\d{3})+$/u.test(body)) {
    body = body.replace(/,/gu, "");
  } else {
    body = body.replace(",", ".");
  }
  const [intPart = "0", fracPart = ""] = body.split(".");
  const digits = `${intPart}${fracPart}`.replace(/^0+(?=\d)/u, "");
  const numerator = BigInt(digits.length > 0 ? digits : "0");
  const denominator = 10n ** BigInt(fracPart.length);
  const value = makeRational(numerator, denominator);
  return negative ? makeRational(-value.num, value.den) : value;
}

function unitFactor(num: bigint, den: bigint): Rational {
  return makeRational(num, den);
}

const UNIT_SPECS: ReadonlyMap<string, UnitSpec> = (() => {
  const map = new Map<string, UnitSpec>();
  const add = (
    names: readonly string[],
    dimension: QuantityDimension,
    baseUnit: string,
    factor: Rational,
    unitLabel?: string,
  ): void => {
    for (const name of names) {
      map.set(name, { dimension, baseUnit, factor, ...(unitLabel ? { unitLabel } : {}) });
    }
  };
  const time = (names: readonly string[], factor: Rational): void =>
    add(names, "time", "second", factor);
  time(["ms", "msec", "millisecond", "milliseconds"], unitFactor(1n, 1000n));
  time(["s", "sec", "secs", "second", "seconds"], ONE);
  time(["min", "mins", "minute", "minutes"], unitFactor(60n, 1n));
  time(["h", "hr", "hrs", "hour", "hours"], unitFactor(3600n, 1n));
  time(["d", "day", "days"], unitFactor(86400n, 1n));
  time(["wk", "wks", "week", "weeks"], unitFactor(604800n, 1n));
  time(["month", "months"], unitFactor(2592000n, 1n));
  time(["quarter", "quarters"], unitFactor(7776000n, 1n));
  time(["year", "years"], unitFactor(31536000n, 1n));

  const data = (names: readonly string[], bytes: bigint): void =>
    add(names, "data", "byte", unitFactor(bytes, 1n));
  data(["b", "byte", "bytes"], 1n);
  data(["kb", "kilobyte", "kilobytes"], 1000n);
  data(["mb", "megabyte", "megabytes"], 1_000_000n);
  data(["gb", "gigabyte", "gigabytes"], 1_000_000_000n);
  data(["tb", "terabyte", "terabytes"], 1_000_000_000_000n);
  data(["kib", "kibibyte", "kibibytes"], 1024n);
  data(["mib", "mebibyte", "mebibytes"], 1024n * 1024n);
  data(["gib", "gibibyte", "gibibytes"], 1024n * 1024n * 1024n);
  data(["tib", "tebibyte", "tebibytes"], 1024n * 1024n * 1024n * 1024n);

  add(["%", "percent", "pct", "prozent"], "percent", "percent", ONE);
  for (const code of [
    "usd", "eur", "gbp", "jpy", "chf", "cad", "aud", "cny", "inr", "sek", "nok", "nzd", "sgd",
  ]) {
    add([code], "currency", "currency", ONE, code.toUpperCase());
  }
  add(["$"], "currency", "currency", ONE, "SYMBOL:$");
  add(["€"], "currency", "currency", ONE, "SYMBOL:€");
  add(["£"], "currency", "currency", ONE, "SYMBOL:£");

  add(["mm", "millimeter", "millimeters", "millimetre", "millimetres"], "length", "meter", unitFactor(1n, 1000n));
  add(["cm", "centimeter", "centimeters", "centimetre", "centimetres"], "length", "meter", unitFactor(1n, 100n));
  add(["m", "meter", "meters", "metre", "metres"], "length", "meter", ONE);
  add(["km", "kilometer", "kilometers", "kilometre", "kilometres"], "length", "meter", unitFactor(1000n, 1n));

  add(["mg", "milligram", "milligrams"], "mass", "gram", unitFactor(1n, 1000n));
  add(["g", "gram", "grams"], "mass", "gram", ONE);
  add(["kg", "kilogram", "kilograms"], "mass", "gram", unitFactor(1000n, 1n));
  return map;
})();

const UNIT_STOPWORDS: ReadonlySet<string> = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "has", "have",
  "in", "is", "it", "of", "on", "or", "per", "that", "the", "this", "to", "was",
  "were", "will", "with", "not", "no", "only", "about", "over", "under", "than",
]);

const NUM_PATTERN = String.raw`\d{1,3}(?:,\d{3})+|\d+(?:[.,]\d+)?`;
const UNIT_PATTERN = String.raw`%|€|\$|£|[A-Za-z][A-Za-z]{0,20}`;
const UNIT_SAFE_PATTERN = String.raw`%|€|\$|£|(?!(?:to|and)\b)[A-Za-z][A-Za-z]{0,20}`;
const CURRENCY_CODES = [
  "usd", "eur", "gbp", "jpy", "chf", "cad", "aud", "cny", "inr", "sek", "nok", "nzd", "sgd",
] as const;
const CURRENCY_PREFIX_PATTERN = String.raw`(?:[$€£]|(?:${CURRENCY_CODES.join("|")})\b)`;
const PREFIX_PHRASE = String.raw`(?:(?:must\s+not\s+exceed|must\s+not\s+be\s+more\s+than|no\s+more\s+than|not\s+more\s+than|no\s+less\s+than|must\s+not|at\s+least|at\s+most|more\s+than|less\s+than|minimum|maximum|min|max)\b\s*|(?:>=|<=|≥|≤|>|<)\s*|(?:only|exactly|about|approximately)\b\s*|~\s*|(?:never|without|not|no|kein|nicht|ohne)\b\s*)`;
const PREFIX_PATTERN = String.raw`(?:${PREFIX_PHRASE})*`;

const BETWEEN_PATTERN = new RegExp(
  String.raw`(?<![\p{L}\p{N}_-])(?<prefix>${PREFIX_PATTERN})between\s+(?<cprefix1>${CURRENCY_PREFIX_PATTERN}\s*)?(?<num1>${NUM_PATTERN})\s*(?<unit1>${UNIT_SAFE_PATTERN})?\s+and\s+(?<cprefix2>${CURRENCY_PREFIX_PATTERN}\s*)?(?<num2>${NUM_PATTERN})\s*(?<unit2>${UNIT_PATTERN})?(?![\p{L}\p{N}])`,
  "giu",
);
const QUANTITY_PATTERN = new RegExp(
  String.raw`(?<![\p{L}\p{N}_-])(?<prefix>${PREFIX_PATTERN})(?<cprefix>${CURRENCY_PREFIX_PATTERN}\s*)?(?<num1>${NUM_PATTERN})(?:\s*(?<unit1>${UNIT_SAFE_PATTERN}))?(?:\s*(?:-|–|—|\bto\b)\s*(?<num2>${NUM_PATTERN})(?:\s*(?<unit2>${UNIT_PATTERN}))?)?(?![\p{L}\p{N}])`,
  "giu",
);

interface PrefixSemantics {
  polarity: "positive" | "negative";
  bound: "exact" | "ge" | "gt" | "le" | "lt";
}

function parsePrefixSemantics(rawPrefix: string): PrefixSemantics {
  let rest = String(rawPrefix ?? "").toLowerCase().replace(/\s+/gu, " ").trim();
  let polarity: "positive" | "negative" = "positive";
  let bound: PrefixSemantics["bound"] = "exact";
  const consumePhrase = (phrase: string): boolean => {
    if (rest === phrase) {
      rest = "";
      return true;
    }
    if (rest.startsWith(`${phrase} `)) {
      rest = rest.slice(phrase.length + 1).trim();
      return true;
    }
    return false;
  };
  while (rest.length > 0) {
    const before = rest;
    if (consumePhrase("must not exceed") || consumePhrase("must not be more than")) {
      bound = "le";
    } else if (consumePhrase("no more than") || consumePhrase("not more than")) {
      bound = "le";
    } else if (consumePhrase("no less than")) {
      bound = "ge";
    } else if (consumePhrase("at least") || consumePhrase("minimum") || consumePhrase("min")) {
      bound = "ge";
    } else if (consumePhrase("at most") || consumePhrase("maximum") || consumePhrase("max")) {
      bound = "le";
    } else if (consumePhrase("more than")) {
      bound = "gt";
    } else if (consumePhrase("less than")) {
      bound = "lt";
    } else if (rest.startsWith(">=")) {
      rest = rest.slice(2).trim();
      bound = "ge";
    } else if (rest.startsWith("≤")) {
      rest = rest.slice(1).trim();
      bound = "le";
    } else if (rest.startsWith(">")) {
      rest = rest.slice(1).trim();
      bound = "gt";
    } else if (rest.startsWith("<=")) {
      rest = rest.slice(2).trim();
      bound = "le";
    } else if (rest.startsWith("≥")) {
      rest = rest.slice(1).trim();
      bound = "ge";
    } else if (rest.startsWith("<")) {
      rest = rest.slice(1).trim();
      bound = "lt";
    } else if (consumePhrase("only") || consumePhrase("exactly") || consumePhrase("about") || consumePhrase("approximately")) {
      // qualifier only
    } else if (rest.startsWith("~")) {
      rest = rest.slice(1).trim();
    } else if (consumePhrase("must not")) {
      polarity = "negative";
    } else if (
      consumePhrase("never") ||
      consumePhrase("without") ||
      consumePhrase("not") ||
      consumePhrase("no") ||
      consumePhrase("kein") ||
      consumePhrase("nicht") ||
      consumePhrase("ohne")
    ) {
      polarity = "negative";
    }
    if (rest === before) break;
  }
  return { polarity, bound };
}

function resolvePrefixCurrency(token: string): UnitSpec | null {
  const trimmed = String(token ?? "").trim();
  if (trimmed.length === 0) return null;
  const lower = trimmed.toLowerCase();
  if (lower === "$") return { dimension: "currency", baseUnit: "currency", factor: ONE, unitLabel: "SYMBOL:$" };
  if (lower === "€") return { dimension: "currency", baseUnit: "currency", factor: ONE, unitLabel: "SYMBOL:€" };
  if (lower === "£") return { dimension: "currency", baseUnit: "currency", factor: ONE, unitLabel: "SYMBOL:£" };
  const known = UNIT_SPECS.get(lower);
  if (known !== undefined && known.dimension === "currency") return known;
  return null;
}

function resolveUnit(token: string): UnitSpec | null {
  const lower = token.toLowerCase();
  const known = UNIT_SPECS.get(lower);
  if (known) return known;
  if (!/^[a-z]{2,20}$/u.test(lower)) return null;
  if (UNIT_STOPWORDS.has(lower)) return null;
  const singular = lower.endsWith("s") && lower.length > 3 ? lower.slice(0, -1) : lower;
  return {
    dimension: "count",
    baseUnit: "count",
    factor: ONE,
    unitLabel: singular,
  };
}

function parseBoundValue(raw: string): Rational | null {
  return parseRationalValue(raw);
}

function buildParsedQuantity(args: {
  raw: string;
  start: number;
  end: number;
  spec: UnitSpec;
  unitToken: string;
  first: Rational;
  second: Rational | null;
  prefix: string;
  hasRange: boolean;
}): ParsedQuantity | null {
  const semantics = parsePrefixSemantics(args.prefix);
  const lowValue = multiplyRational(args.first, args.spec.factor);
  const highValue = args.second !== null ? multiplyRational(args.second, args.spec.factor) : null;
  let low: Rational | null = lowValue;
  let high: Rational | null = highValue;
  let lowInclusive = true;
  let highInclusive = true;
  if (args.hasRange && highValue !== null) {
    if (compareRational(lowValue, highValue) > 0) {
      low = highValue;
      high = lowValue;
    } else {
      low = lowValue;
      high = highValue;
    }
  } else if (semantics.bound === "ge") {
    low = lowValue;
    high = null;
  } else if (semantics.bound === "gt") {
    low = lowValue;
    lowInclusive = false;
    high = null;
  } else if (semantics.bound === "le") {
    low = null;
    high = lowValue;
  } else if (semantics.bound === "lt") {
    low = null;
    high = lowValue;
    highInclusive = false;
  } else {
    low = lowValue;
    high = lowValue;
  }
  const unitLabel = args.spec.unitLabel ?? args.spec.baseUnit;
  return {
    raw: args.raw,
    start: args.start,
    end: args.end,
    dimension: args.spec.dimension,
    unit: args.unitToken,
    baseUnit: args.spec.baseUnit,
    unitLabel,
    low,
    high,
    lowInclusive,
    highInclusive,
    polarity: semantics.polarity,
  };
}

export function parseDeclaredQuantities(text: string): ParsedQuantity[] {
  const source = String(text ?? "");
  if (source.length === 0) return [];
  const out: ParsedQuantity[] = [];
  const betweenSpans: Array<{ start: number; end: number }> = [];
  BETWEEN_PATTERN.lastIndex = 0;
  let betweenMatch: RegExpExecArray | null;
  while ((betweenMatch = BETWEEN_PATTERN.exec(source)) !== null) {
    const raw = betweenMatch[0] ?? "";
    const start = betweenMatch.index;
    const end = start + raw.length;
    betweenSpans.push({ start, end });
    const groups = betweenMatch.groups ?? {};
    const first = parseBoundValue(groups["num1"] ?? "");
    const second = parseBoundValue(groups["num2"] ?? "");
    if (first === null || second === null) continue;
    const unit1Token = groups["unit1"] ?? "";
    const unit2Token = groups["unit2"] ?? "";
    const cprefix1 = resolvePrefixCurrency(groups["cprefix1"] ?? "");
    const cprefix2 = resolvePrefixCurrency(groups["cprefix2"] ?? "");
    const spec1 = unit1Token.length > 0 ? resolveUnit(unit1Token) : unit2Token.length > 0 ? resolveUnit(unit2Token) : cprefix1 ?? cprefix2;
    const spec2 = unit2Token.length > 0 ? resolveUnit(unit2Token) : unit1Token.length > 0 ? resolveUnit(unit1Token) : cprefix2 ?? cprefix1;
    if (spec1 === null || spec2 === null) continue;
    if (spec1.dimension !== spec2.dimension) continue;
    const scaled1 = multiplyRational(first, spec1.factor);
    const scaled2 = multiplyRational(second, spec2.factor);
    const semantics = parsePrefixSemantics(groups["prefix"] ?? "");
    let low = scaled1;
    let high = scaled2;
    if (compareRational(low, high) > 0) {
      low = scaled2;
      high = scaled1;
    }
    const unitToken = unit1Token.length > 0 ? unit1Token : unit2Token.length > 0 ? unit2Token : (groups["cprefix1"] ?? groups["cprefix2"] ?? "").trim();
    const spec = spec1;
    out.push({
      raw,
      start,
      end,
      dimension: spec.dimension,
      unit: unitToken,
      baseUnit: spec.baseUnit,
      unitLabel: spec.unitLabel ?? spec.baseUnit,
      low,
      high,
      lowInclusive: true,
      highInclusive: true,
      polarity: semantics.polarity,
    });
  }

  QUANTITY_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = QUANTITY_PATTERN.exec(source)) !== null) {
    const raw = match[0] ?? "";
    if (raw.length === 0) {
      QUANTITY_PATTERN.lastIndex += 1;
      continue;
    }
    const start = match.index;
    const end = start + raw.length;
    if (betweenSpans.some((span) => start < span.end && end > span.start)) continue;
    const groups = match.groups ?? {};
    const num1 = groups["num1"] ?? "";
    const num2 = groups["num2"];
    const unitToken = groups["unit2"] ?? groups["unit1"] ?? "";
    const currencyPrefix = resolvePrefixCurrency(groups["cprefix"] ?? "");
    let spec: UnitSpec | null = unitToken.length > 0 ? resolveUnit(unitToken) : null;
    if (spec === null) spec = currencyPrefix;
    if (spec === null) continue;
    const first = parseBoundValue(num1);
    if (first === null) continue;
    const second = num2 !== undefined && num2 !== null && num2.length > 0 ? parseBoundValue(num2) : null;
    if (num2 !== undefined && num2 !== null && num2.length > 0 && second === null) continue;
    const hasRange = second !== null;
    if (hasRange) {
      const unit1Token = groups["unit1"] ?? "";
      const unit2Token = groups["unit2"] ?? groups["unit1"] ?? "";
      const spec1 = unit1Token.length > 0 ? resolveUnit(unit1Token) : spec;
      const spec2 = unit2Token.length > 0 ? resolveUnit(unit2Token) : spec;
      if (spec1 === null || spec2 === null) continue;
      if (spec1.dimension !== spec2.dimension) continue;
      const scaled1 = multiplyRational(first, spec1.factor);
      const scaled2 = multiplyRational(second, spec2.factor);
      const semantics = parsePrefixSemantics(groups["prefix"] ?? "");
      let low = scaled1;
      let high = scaled2;
      if (compareRational(low, high) > 0) {
        low = scaled2;
        high = scaled1;
      }
      const chosenUnit = unit1Token.length > 0 ? unit1Token : unit2Token.length > 0 ? unit2Token : (groups["cprefix"] ?? "").trim();
      const chosenSpec = spec1;
      out.push({
        raw,
        start,
        end,
        dimension: chosenSpec.dimension,
        unit: chosenUnit,
        baseUnit: chosenSpec.baseUnit,
        unitLabel: chosenSpec.unitLabel ?? chosenSpec.baseUnit,
        low,
        high,
        lowInclusive: true,
        highInclusive: true,
        polarity: semantics.polarity,
      });
      continue;
    }
    const built = buildParsedQuantity({
      raw,
      start,
      end,
      spec,
      unitToken: unitToken.length > 0 ? unitToken : (groups["cprefix"] ?? "").trim(),
      first,
      second: null,
      prefix: groups["prefix"] ?? "",
      hasRange: false,
    });
    if (built !== null) out.push(built);
  }
  out.sort((a, b) => a.start - b.start);
  return out;
}

function normalizeKey(value: string): string {
  return String(value ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/gu, " ");
}

function maskedContextKey(text: string, quantities: readonly ParsedQuantity[]): string {
  let masked = String(text ?? "");
  const sorted = [...quantities].sort((a, b) => b.start - a.start);
  for (const quantity of sorted) {
    masked = `${masked.slice(0, quantity.start)} ${masked.slice(quantity.end)}`;
  }
  return normalizeKey(masked);
}

export function buildQuantityClaim(input: {
  text: string;
  subject?: string;
  attribute?: string;
  scopeId?: string;
  claimKey?: string;
  contextKey?: string;
  validAt?: number;
  invalidAt?: number;
}): QuantityClaim {
  const text = String(input.text ?? "");
  const quantities = parseDeclaredQuantities(text);
  const subject = input.subject !== undefined ? normalizeKey(input.subject) : undefined;
  const attribute = input.attribute !== undefined ? normalizeKey(input.attribute) : undefined;
  const contextParts: string[] = [];
  if (input.claimKey !== undefined && input.claimKey.trim().length > 0) {
    contextParts.push(`k:${normalizeKey(input.claimKey)}`);
  }
  if (subject) contextParts.push(`s:${subject}`);
  if (attribute) contextParts.push(`a:${attribute}`);
  const derivedContext = maskedContextKey(text, quantities);
  if (derivedContext.length > 0) contextParts.push(`c:${derivedContext}`);
  const contextKey =
    input.contextKey !== undefined && input.contextKey.trim().length > 0
      ? normalizeKey(input.contextKey)
      : contextParts.join("|");
  return {
    text,
    ...(subject !== undefined ? { subject } : {}),
    ...(attribute !== undefined ? { attribute } : {}),
    ...(input.scopeId !== undefined ? { scopeId: input.scopeId } : {}),
    ...(contextKey.length > 0 ? { contextKey } : {}),
    ...(input.validAt !== undefined && Number.isFinite(input.validAt)
      ? { validAt: input.validAt }
      : {}),
    ...(input.invalidAt !== undefined && Number.isFinite(input.invalidAt)
      ? { invalidAt: input.invalidAt }
      : {}),
    quantities,
  };
}

export function quantityContextForClaimKey(claimKey?: string): string | undefined {
  if (claimKey === undefined) return undefined;
  const normalized = normalizeKey(claimKey);
  return normalized.length > 0 ? `k:${normalized}` : undefined;
}

function currencyComparableLabel(quantity: ParsedQuantity): string {
  const raw = String(quantity.raw ?? "").trimStart();
  if (raw.startsWith("$")) return "USD";
  if (raw.startsWith("€")) return "EUR";
  if (raw.startsWith("£")) return "GBP";
  return quantity.unitLabel.toUpperCase();
}

function sameDimension(left: ParsedQuantity, right: ParsedQuantity): boolean {
  if (left.dimension !== right.dimension) return false;
  if (left.dimension === "currency") {
    return currencyComparableLabel(left) === currencyComparableLabel(right);
  }
  if (left.dimension === "count") {
    return left.unitLabel === right.unitLabel;
  }
  return true;
}

function isPointQuantity(quantity: ParsedQuantity): boolean {
  return (
    quantity.low !== null &&
    quantity.high !== null &&
    rationalEqual(quantity.low, quantity.high) &&
    quantity.lowInclusive &&
    quantity.highInclusive
  );
}

function calendarYearMonthEquivalent(left: ParsedQuantity, right: ParsedQuantity): boolean {
  if (left.dimension !== "time" || right.dimension !== "time") return false;
  if (left.polarity !== right.polarity) return false;
  if (!isPointQuantity(left) || !isPointQuantity(right)) return false;
  const leftUnit = String(left.unit ?? "").toLowerCase();
  const rightUnit = String(right.unit ?? "").toLowerCase();
  const isYear = (unit: string): boolean => unit === "year" || unit === "years";
  const isMonth = (unit: string): boolean => unit === "month" || unit === "months";
  if (!((isYear(leftUnit) && isMonth(rightUnit)) || (isMonth(leftUnit) && isYear(rightUnit)))) {
    return false;
  }
  const yearQuantity = isYear(leftUnit) ? left : right;
  const monthQuantity = isYear(leftUnit) ? right : left;
  const yearLow = yearQuantity.low;
  const monthLow = monthQuantity.low;
  if (yearLow === null || monthLow === null) return false;
  // Compare calendar coefficients: (yearValue / 31536000) * 12 == monthValue / 2592000.
  return (
    yearLow.num * 12n * monthLow.den * 2592000n ===
    monthLow.num * yearLow.den * 31536000n
  );
}

function intervalIntersects(left: ParsedQuantity, right: ParsedQuantity): boolean {
  let chosenLow: Rational | null = null;
  let chosenLowInclusive = true;
  if (left.low === null) {
    chosenLow = right.low;
    chosenLowInclusive = right.lowInclusive;
  } else if (right.low === null) {
    chosenLow = left.low;
    chosenLowInclusive = left.lowInclusive;
  } else {
    const cmp = compareRational(left.low, right.low);
    if (cmp > 0) {
      chosenLow = left.low;
      chosenLowInclusive = left.lowInclusive;
    } else if (cmp < 0) {
      chosenLow = right.low;
      chosenLowInclusive = right.lowInclusive;
    } else {
      chosenLow = left.low;
      chosenLowInclusive = left.lowInclusive && right.lowInclusive;
    }
  }
  let chosenHigh: Rational | null = null;
  let chosenHighInclusive = true;
  if (left.high === null) {
    chosenHigh = right.high;
    chosenHighInclusive = right.highInclusive;
  } else if (right.high === null) {
    chosenHigh = left.high;
    chosenHighInclusive = left.highInclusive;
  } else {
    const cmp = compareRational(left.high, right.high);
    if (cmp < 0) {
      chosenHigh = left.high;
      chosenHighInclusive = left.highInclusive;
    } else if (cmp > 0) {
      chosenHigh = right.high;
      chosenHighInclusive = right.highInclusive;
    } else {
      chosenHigh = left.high;
      chosenHighInclusive = left.highInclusive && right.highInclusive;
    }
  }
  if (chosenLow === null || chosenHigh === null) return true;
  const cmp = compareRational(chosenLow, chosenHigh);
  if (cmp > 0) return false;
  if (cmp === 0) return chosenLowInclusive && chosenHighInclusive;
  return true;
}

function quantitiesEquivalent(left: ParsedQuantity, right: ParsedQuantity): boolean {
  if (!sameDimension(left, right)) return false;
  if (left.polarity !== right.polarity) return false;
  if (left.lowInclusive !== right.lowInclusive) return false;
  if (left.highInclusive !== right.highInclusive) return false;
  const lowEqual =
    left.low === null && right.low === null
      ? true
      : left.low !== null && right.low !== null && rationalEqual(left.low, right.low);
  const highEqual =
    left.high === null && right.high === null
      ? true
      : left.high !== null && right.high !== null && rationalEqual(left.high, right.high);
  return lowEqual && highEqual;
}

function intervalsOverlap(left: QuantityClaim, right: QuantityClaim): boolean {
  const leftStart = left.validAt ?? Number.NEGATIVE_INFINITY;
  const leftEnd = left.invalidAt ?? Number.POSITIVE_INFINITY;
  const rightStart = right.validAt ?? Number.NEGATIVE_INFINITY;
  const rightEnd = right.invalidAt ?? Number.POSITIVE_INFINITY;
  return Math.max(leftStart, rightStart) < Math.min(leftEnd, rightEnd);
}

function claimsComparable(left: QuantityClaim, right: QuantityClaim): boolean {
  if (
    left.scopeId !== undefined &&
    right.scopeId !== undefined &&
    left.scopeId !== right.scopeId
  ) {
    return false;
  }
  if (
    left.subject !== undefined &&
    right.subject !== undefined &&
    left.subject !== right.subject
  ) {
    return false;
  }
  if (
    left.attribute !== undefined &&
    right.attribute !== undefined &&
    left.attribute !== right.attribute
  ) {
    return false;
  }
  if (
    left.contextKey !== undefined &&
    right.contextKey !== undefined &&
    left.contextKey !== right.contextKey
  ) {
    return false;
  }
  if (!intervalsOverlap(left, right)) return false;
  return true;
}

export function compareQuantityClaims(
  left: QuantityClaim,
  right: QuantityClaim,
): QuantityRelation {
  if (left.quantities.length === 0 || right.quantities.length === 0) {
    return "not_applicable";
  }
  if (!claimsComparable(left, right)) return "gap";
  let comparablePairs = 0;
  let allEquivalent = left.quantities.length === 1 && right.quantities.length === 1;
  for (const lq of left.quantities) {
    for (const rq of right.quantities) {
      if (!sameDimension(lq, rq)) continue;
      comparablePairs += 1;
      if (lq.polarity !== rq.polarity) return "contested";
      if (calendarYearMonthEquivalent(lq, rq)) continue;
      if (!intervalIntersects(lq, rq)) return "contested";
      if (!quantitiesEquivalent(lq, rq)) allEquivalent = false;
    }
  }
  if (comparablePairs === 0) return "gap";
  return allEquivalent ? "equivalent" : "compatible";
}

export function quantityConflict(
  leftText: string,
  rightText: string,
  options: {
    leftSubject?: string;
    rightSubject?: string;
    leftAttribute?: string;
    rightAttribute?: string;
    leftScopeId?: string;
    rightScopeId?: string;
    leftValidAt?: number;
    leftInvalidAt?: number;
    rightValidAt?: number;
    rightInvalidAt?: number;
  } = {},
): QuantityRelation {
  const left = buildQuantityClaim({
    text: leftText,
    ...(options.leftSubject !== undefined ? { subject: options.leftSubject } : {}),
    ...(options.leftAttribute !== undefined ? { attribute: options.leftAttribute } : {}),
    ...(options.leftScopeId !== undefined ? { scopeId: options.leftScopeId } : {}),
    ...(options.leftValidAt !== undefined ? { validAt: options.leftValidAt } : {}),
    ...(options.leftInvalidAt !== undefined ? { invalidAt: options.leftInvalidAt } : {}),
  });
  const right = buildQuantityClaim({
    text: rightText,
    ...(options.rightSubject !== undefined ? { subject: options.rightSubject } : {}),
    ...(options.rightAttribute !== undefined ? { attribute: options.rightAttribute } : {}),
    ...(options.rightScopeId !== undefined ? { scopeId: options.rightScopeId } : {}),
    ...(options.rightValidAt !== undefined ? { validAt: options.rightValidAt } : {}),
    ...(options.rightInvalidAt !== undefined ? { invalidAt: options.rightInvalidAt } : {}),
  });
  return compareQuantityClaims(left, right);
}

export function declaredQuantitySetsEquivalent(
  leftText: string,
  rightText: string,
): boolean {
  const left = buildQuantityClaim({ text: String(leftText ?? "") });
  const right = buildQuantityClaim({ text: String(rightText ?? "") });
  return compareQuantityClaims(left, right) === "equivalent";
}

/**
 * Mask every parsed quantity span with a neutral token so remaining text can
 * be compared by the paraphrase gate without the raw numeric values.
 */
export function maskDeclaredQuantities(text: string): string {
  const source = String(text ?? "");
  const quantities = parseDeclaredQuantities(source);
  if (quantities.length === 0) return source;
  let masked = source;
  for (const quantity of [...quantities].sort((a, b) => b.start - a.start)) {
    masked = `${masked.slice(0, quantity.start)} quantity ${masked.slice(quantity.end)}`;
  }
  return masked;
}

export function quantitiesAreComparable(leftText: string, rightText: string): boolean {
  const left = parseDeclaredQuantities(leftText);
  const right = parseDeclaredQuantities(rightText);
  if (left.length === 0 || right.length === 0) return false;
  return left.some((lq) => right.some((rq) => sameDimension(lq, rq)));
}
