#!/usr/bin/env bun
/** Raw-row receipt linkage verifier (`cortex/p89-receipts@1`): linkage, not product success. */

import { readFileSync } from "node:fs";

export interface ReceiptKey {
  track: string;
  world: string;
  cluster: string;
  variant: string;
  budget: number;
  trial: number;
  revision: string;
  stage: string;
  build: string;
  artifactDigest: string;
}

export interface Receipt extends ReceiptKey {
  status: "pass" | "fail" | "timeout";
  latencyMs: number;
  tokens: number;
  calls: number;
  costUsd: number | null;
}

export interface ReceiptVerification {
  ok: boolean;
  errors: string[];
  total: number;
  passed: number;
}

const STRING_FIELDS = ["track", "world", "cluster", "variant", "revision", "stage"] as const;
const IDENTITY_STRING_FIELDS: ReadonlySet<string> = new Set([
  "track",
  "world",
  "variant",
  "revision",
  "stage",
]);
const IDENTITY_FIELDS = ["track", "world", "variant", "budget", "trial", "revision", "stage"] as const;
const NUMBER_IDENTITY_FIELDS = ["budget", "trial"] as const;
const STATUSES: ReadonlySet<unknown> = new Set(["pass", "fail", "timeout"]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;
const isNonNegativeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0;
const isNonNegativeFinite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
const isSha256Hex = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-fA-F]{64}$/u.test(value);

const identityKey = (record: Record<string, unknown>): string =>
  IDENTITY_FIELDS.map((field) => String(record[field])).join("\u0000");
const identityLabel = (record: Record<string, unknown>): string =>
  IDENTITY_FIELDS.map((field) => `${field}=${String(record[field])}`).join("/");

function validateKey(
  record: Record<string, unknown>,
  prefix: string,
  errors: string[],
): boolean {
  let validIdentity = true;
  for (const field of STRING_FIELDS) {
    if (!isNonEmptyString(record[field])) {
      errors.push(`${prefix}: ${field} must be a non-empty string`);
      if (IDENTITY_STRING_FIELDS.has(field)) validIdentity = false;
    }
  }
  for (const field of NUMBER_IDENTITY_FIELDS) {
    if (!isNonNegativeInteger(record[field])) {
      errors.push(`${prefix}: ${field} must be a non-negative integer`);
      validIdentity = false;
    }
  }
  if (!isSha256Hex(record["build"])) {
    errors.push(`${prefix}: build must be a 64-character hex SHA256 digest`);
  }
  if (!isSha256Hex(record["artifactDigest"])) {
    errors.push(`${prefix}: artifactDigest must be a 64-character hex SHA256 digest`);
  }
  return validIdentity;
}

interface ExpectedEntry {
  identity: string;
  label: string;
  record: Record<string, unknown>;
}

export function verifyReceipts(
  expected: readonly ReceiptKey[],
  rows: readonly Receipt[],
): ReceiptVerification {
  const errors: string[] = [];
  const total = Array.isArray(rows) ? rows.length : 0;
  const expectedEntries: ExpectedEntry[] = [];
  const expectedByIdentity = new Map<string, ExpectedEntry>();
  const seenRows = new Map<string, number>();

  if (!Array.isArray(expected)) {
    errors.push("expected: receipt key roster must be an array");
  } else if (expected.length === 0) {
    errors.push("expected: receipt key roster must not be empty");
  } else {
    const seenExpected = new Map<string, number>();
    expected.forEach((raw: unknown, index) => {
      const prefix = `expected[${index}]`;
      if (!isRecord(raw)) {
        errors.push(`${prefix}: receipt key must be an object`);
        return;
      }
      if (!validateKey(raw, prefix, errors)) return;
      const identity = identityKey(raw);
      const first = seenExpected.get(identity);
      if (first !== undefined) {
        errors.push(
          `duplicate: expected[${index}] repeats identity ${identityLabel(raw)} (first at expected[${first}])`,
        );
        return;
      }
      seenExpected.set(identity, index);
      const entry: ExpectedEntry = { identity, label: identityLabel(raw), record: raw };
      expectedEntries.push(entry);
      expectedByIdentity.set(identity, entry);
    });
  }

  let passed = 0;
  if (!Array.isArray(rows)) {
    errors.push("rows: observed receipt rows must be an array");
  } else {
    rows.forEach((raw: unknown, index) => {
      const prefix = `row[${index}]`;
      if (!isRecord(raw)) {
        errors.push(`${prefix}: receipt must be an object`);
        return;
      }
      const errorsBeforeRow = errors.length;
      const validIdentity = validateKey(raw, prefix, errors);
      if (!STATUSES.has(raw["status"])) {
        errors.push(`${prefix}: status must be pass, fail or timeout`);
      }
      if (!isNonNegativeFinite(raw["latencyMs"])) {
        errors.push(`${prefix}: latencyMs must be a finite non-negative number`);
      }
      if (!isNonNegativeInteger(raw["tokens"])) {
        errors.push(`${prefix}: tokens must be a finite non-negative integer`);
      }
      if (!isNonNegativeInteger(raw["calls"])) {
        errors.push(`${prefix}: calls must be a finite non-negative integer`);
      }
      if (raw["costUsd"] !== null && !isNonNegativeFinite(raw["costUsd"])) {
        errors.push(`${prefix}: costUsd must be null or a finite non-negative number`);
      }
      if (!validIdentity) return;

      const identity = identityKey(raw);
      const label = identityLabel(raw);
      const first = seenRows.get(identity);
      if (first !== undefined) {
        errors.push(
          `duplicate: row[${index}] repeats identity ${label} (first at row[${first}])`,
        );
      } else {
        seenRows.set(identity, index);
      }
      const expectedEntry = expectedByIdentity.get(identity);
      if (expectedEntry === undefined) {
        errors.push(`unexpected: row[${index}] identity ${label} is not in expected roster`);
        return;
      }
      const expectedRecord = expectedEntry.record;
      if (raw["cluster"] !== expectedRecord["cluster"]) {
        errors.push(
          `roster: row[${index}] ${label} cluster ${JSON.stringify(raw["cluster"])} does not match expected ${JSON.stringify(expectedRecord["cluster"])}`,
        );
      }
      if (
        raw["build"] !== expectedRecord["build"] ||
        raw["artifactDigest"] !== expectedRecord["artifactDigest"]
      ) {
        const swapped = expectedEntries.find(
          (candidate) =>
            candidate.identity !== identity &&
            candidate.record["build"] === raw["build"] &&
            candidate.record["artifactDigest"] === raw["artifactDigest"],
        );
        errors.push(
          swapped === undefined
            ? `arm-swap: row[${index}] ${label} build/artifactDigest does not match expected receipt`
            : `arm-swap: row[${index}] ${label} carries build/artifactDigest of expected ${swapped.label}`,
        );
      }
      if (raw["status"] === "pass" && errors.length === errorsBeforeRow) passed += 1;
    });
  }

  for (const entry of expectedEntries) {
    if (!seenRows.has(entry.identity)) {
      errors.push(`missing: expected receipt ${entry.label} has no row`);
    }
  }
  return { ok: errors.length === 0, errors, total, passed };
}

const USAGE = "Usage: bun evals/reproduce/src/p89-receipts.ts <expected.json> <rows.json>";

function readJson(path: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(readFileSync(path, "utf8")) as unknown };
  } catch {
    return { ok: false };
  }
}

export function runReceiptCli(argv: readonly string[]): number {
  const [expectedPath, rowsPath] = argv;
  if (argv.length !== 2 || expectedPath === undefined || rowsPath === undefined) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const expectedFile = readJson(expectedPath);
  if (!expectedFile.ok) {
    process.stderr.write("usage error: cannot read expected file\n");
    return 2;
  }
  const rowsFile = readJson(rowsPath);
  if (!rowsFile.ok) {
    process.stderr.write("usage error: cannot read rows file\n");
    return 2;
  }
  if (!Array.isArray(expectedFile.value) || !Array.isArray(rowsFile.value)) {
    process.stderr.write(`usage error: expected and rows files must be JSON arrays\n${USAGE}\n`);
    return 2;
  }
  const result = verifyReceipts(
    expectedFile.value as readonly ReceiptKey[],
    rowsFile.value as readonly Receipt[],
  );
  process.stdout.write(`${JSON.stringify(result)}\n`);
  return result.ok ? 0 : 1;
}

if (import.meta.main) {
  process.exit(runReceiptCli(process.argv.slice(2)));
}
