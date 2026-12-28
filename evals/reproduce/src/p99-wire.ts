/**
 * Shared wire-corpus loader for the Bun and Python evaluators
 * (`cortex/wire-cases@1`).
 *
 * The corpus stores each input as the raw JSON text in `wire`, so both
 * runtimes parse identical bytes. Both loaders validate the envelope, every
 * case envelope, uniqueness of ids, wire JSON parseability and the presence of
 * a boolean `expected.ok` before returning the validated case array.
 */

export const WIRE_CASES_SCHEMA = "cortex/wire-cases@1" as const;
export const WIRE_CASE_FAMILIES = [
  "answer",
  "fence",
  "resolution",
  "restrictions",
] as const;

export type WireCaseFamily = (typeof WIRE_CASE_FAMILIES)[number];

export interface WireCaseExpected {
  ok: boolean;
  code?: string;
  rendered?: string;
}

export interface WireCase {
  id: string;
  family: WireCaseFamily;
  /** Raw JSON text; consumers parse these exact bytes once per runtime. */
  wire: string;
  expected: WireCaseExpected;
}

export interface WireCasesDocument {
  schema: typeof WIRE_CASES_SCHEMA;
  cases: WireCase[];
}

export class WireCasesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WireCasesError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

/**
 * Validate and return the cases array. Never returns partially validated
 * cases: duplicate ids, malformed JSON, a non-string wire payload, a bad
 * family or a missing/non-boolean `expected.ok` throw `WireCasesError`.
 */
export function loadWireCases(text: string): WireCase[] {
  if (typeof text !== "string") {
    throw new WireCasesError("wire corpus text must be a string");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new WireCasesError(`wire corpus is invalid JSON: ${detail}`);
  }
  if (!isRecord(parsed)) {
    throw new WireCasesError("wire corpus must be a JSON object");
  }
  if (parsed["schema"] !== WIRE_CASES_SCHEMA) {
    throw new WireCasesError(`wire corpus schema must be ${WIRE_CASES_SCHEMA}`);
  }
  const rawCases = parsed["cases"];
  if (!Array.isArray(rawCases)) {
    throw new WireCasesError("wire corpus cases must be an array");
  }
  const families = new Set<string>(WIRE_CASE_FAMILIES);
  const seenIds = new Set<string>();
  const cases: WireCase[] = [];
  for (let index = 0; index < rawCases.length; index += 1) {
    const raw = rawCases[index];
    if (!isRecord(raw)) {
      throw new WireCasesError(`case ${index} must be an object`);
    }
    const id = raw["id"];
    if (typeof id !== "string" || id.trim().length === 0) {
      throw new WireCasesError(`case ${index} id must be a non-empty string`);
    }
    if (seenIds.has(id)) {
      throw new WireCasesError(`duplicate case id: ${id}`);
    }
    seenIds.add(id);
    const family = raw["family"];
    if (typeof family !== "string" || !families.has(family)) {
      throw new WireCasesError(`case ${id} family is invalid: ${String(family)}`);
    }
    const wire = raw["wire"];
    if (typeof wire !== "string") {
      throw new WireCasesError(`case ${id} wire must be a raw JSON string`);
    }
    try {
      JSON.parse(wire);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new WireCasesError(`case ${id} wire is invalid JSON: ${detail}`);
    }
    const rawExpected = raw["expected"];
    if (!isRecord(rawExpected)) {
      throw new WireCasesError(`case ${id} expected must be an object`);
    }
    if (!hasOwn(rawExpected, "ok") || typeof rawExpected["ok"] !== "boolean") {
      throw new WireCasesError(`case ${id} expected.ok must be a boolean`);
    }
    const expected: WireCaseExpected = { ok: rawExpected["ok"] as boolean };
    if (hasOwn(rawExpected, "code")) {
      const code = rawExpected["code"];
      if (typeof code !== "string" || code.trim().length === 0) {
        throw new WireCasesError(`case ${id} expected.code must be a non-empty string`);
      }
      expected.code = code;
    }
    if (hasOwn(rawExpected, "rendered")) {
      const rendered = rawExpected["rendered"];
      if (typeof rendered !== "string") {
        throw new WireCasesError(`case ${id} expected.rendered must be a string`);
      }
      expected.rendered = rendered;
    }
    cases.push({ id, family: family as WireCaseFamily, wire, expected });
  }
  return cases;
}

export default loadWireCases;
