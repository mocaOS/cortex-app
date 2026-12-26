#!/usr/bin/env bun
/**
 * Clean offline CLI for the qualification bundle verifier.
 *
 *   bun --no-env-file run evals/reproduce/src/verify-qualification.ts <bundle-dir> --json
 *
 * Exit codes: 0 valid/honest bundle, 1 invalid bundle, 2 usage error.
 * Pure and offline: no network, no environment reads beyond argv, no writes.
 */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  QUALIFICATION_VERIFICATION_SCHEMA,
  verifyQualificationBundle,
  type QualificationVerificationResult,
} from "./p62-verifier.ts";
import {
  THRESHOLD_REASON_CODES,
  verifyQualificationThresholds,
  type QualificationThresholdVerificationResult,
} from "./p63-threshold-verifier.ts";

export const VERIFY_QUALIFICATION_USAGE = [
  "Cortex qualification bundle verifier (offline)",
  "",
  "Usage: bun --no-env-file run evals/reproduce/src/verify-qualification.ts <bundle-dir> [--json]",
  "",
  "  <bundle-dir>  Directory containing manifest.json and declared receipts",
  "  --json        Print the full cortex/qualification-verification@1 receipt as JSON",
  "  --thresholds  Also run the mechanical qualification threshold verifier",
  "  --expected-tree <digest>  Expected sealed product tree digest (post-seal drift)",
  "  --help        Show this help",
  "",
  "Exit codes: 0 valid/honest bundle, 1 invalid bundle, 2 usage error.",
].join("\n");

export interface ParsedVerifyQualificationArgs {
  bundleDir: string | null;
  json: boolean;
  help: boolean;
  thresholds?: boolean;
  expectedTree?: string;
}

export class VerifyQualificationUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VerifyQualificationUsageError";
  }
}

export function parseVerifyQualificationArgs(
  argv: readonly string[] = process.argv.slice(2),
  cwd: string = process.cwd(),
): ParsedVerifyQualificationArgs {
  let bundleRaw: string | undefined;
  let json = false;
  let help = false;
  let thresholds: boolean | undefined;
  let expectedTree: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] as string;
    if (token === "--json") {
      json = true;
      continue;
    }
    if (token === "--thresholds") {
      thresholds = true;
      continue;
    }
    if (token === "--expected-tree") {
      const value = argv[index + 1];
      index += 1;
      if (value === undefined || value.trim().length === 0 || value.startsWith("--")) {
        throw new VerifyQualificationUsageError("--expected-tree requires a digest");
      }
      expectedTree = value.trim();
      continue;
    }
    if (token.startsWith("--expected-tree=")) {
      const value = token.slice("--expected-tree=".length).trim();
      if (value.length === 0) {
        throw new VerifyQualificationUsageError("--expected-tree requires a digest");
      }
      expectedTree = value;
      continue;
    }
    if (token === "--help" || token === "-h") {
      help = true;
      continue;
    }
    if (token.startsWith("--")) {
      throw new VerifyQualificationUsageError(`unknown flag: ${token}`);
    }
    if (bundleRaw !== undefined) {
      throw new VerifyQualificationUsageError(
        `unexpected extra positional argument: ${token}`,
      );
    }
    if (token.trim().length === 0) {
      throw new VerifyQualificationUsageError("bundle directory must be non-empty");
    }
    bundleRaw = token;
  }
  const parsed: ParsedVerifyQualificationArgs = help
    ? { bundleDir: null, json, help: true }
    : bundleRaw === undefined
      ? (() => {
          throw new VerifyQualificationUsageError("bundle directory is required");
        })()
      : { bundleDir: resolve(cwd, bundleRaw), json, help: false };
  if (thresholds !== undefined) parsed.thresholds = thresholds;
  if (expectedTree !== undefined) parsed.expectedTree = expectedTree;
  return parsed;
}

export interface VerifyQualificationCliIo {
  cwd?: string;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

export interface VerifyQualificationCliOutcome {
  exitCode: 0 | 1 | 2;
  result:
    | (QualificationVerificationResult & {
        thresholdVerification?: QualificationThresholdVerificationResult;
      })
    | null;
  thresholdResult?: QualificationThresholdVerificationResult;
}

function mergeThresholdResult(
  base: QualificationVerificationResult,
  threshold: QualificationThresholdVerificationResult,
): QualificationVerificationResult & {
  thresholdVerification: QualificationThresholdVerificationResult;
} {
  const ok = base.ok && threshold.ok;
  return {
    ...base,
    ok,
    exitCode: ok ? 0 : 1,
    errors: [...base.errors, ...threshold.errors],
    thresholdVerification: threshold,
  };
}

function checkExpectedTreeDrift(
  bundleDir: string,
  expectedTree: string,
  base: QualificationVerificationResult,
): QualificationVerificationResult {
  const manifestPath = join(bundleDir, "manifest.json");
  if (!existsSync(manifestPath)) return base;
  let sealedTree: unknown;
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      candidate?: { treeDigest?: unknown };
    };
    sealedTree = parsed?.candidate?.treeDigest;
  } catch {
    return base;
  }
  if (typeof sealedTree === "string" && sealedTree === expectedTree) return base;
  return {
    ...base,
    ok: false,
    exitCode: 1,
    errors: [
      ...base.errors,
      {
        code: THRESHOLD_REASON_CODES.postSealDrift,
        path: "manifest.candidate.treeDigest",
        message: `sealed product bytes drifted after qualification: manifest.candidate.treeDigest=${String(
          sealedTree,
        )} expectedTree=${expectedTree}`,
      },
    ],
  };
}

export function runVerifyQualificationCli(
  argv: readonly string[] = process.argv.slice(2),
  io: VerifyQualificationCliIo = {},
): VerifyQualificationCliOutcome {
  const out = io.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
  const err = io.stderr ?? ((line: string) => process.stderr.write(`${line}\n`));
  let parsed: ParsedVerifyQualificationArgs;
  try {
    parsed = parseVerifyQualificationArgs(argv, io.cwd ?? process.cwd());
  } catch (error) {
    if (error instanceof VerifyQualificationUsageError) {
      err(`verify-qualification: ${error.message}`);
      err(VERIFY_QUALIFICATION_USAGE);
      return { exitCode: 2, result: null };
    }
    throw error;
  }
  if (parsed.help) {
    out(VERIFY_QUALIFICATION_USAGE);
    return { exitCode: 0, result: null };
  }
  const bundleDir = parsed.bundleDir as string;
  let result: QualificationVerificationResult & {
    thresholdVerification?: QualificationThresholdVerificationResult;
  } = verifyQualificationBundle(bundleDir);
  let thresholdResult: QualificationThresholdVerificationResult | undefined;
  if (parsed.thresholds === true) {
    thresholdResult = verifyQualificationThresholds(bundleDir, {
      ...(parsed.expectedTree !== undefined
        ? { currentTreeDigest: parsed.expectedTree }
        : {}),
    });
    result = mergeThresholdResult(result, thresholdResult);
  } else if (parsed.expectedTree !== undefined) {
    result = checkExpectedTreeDrift(bundleDir, parsed.expectedTree, result);
  }
  if (parsed.json) {
    out(
      JSON.stringify({
        ...result,
        schema: result.schema ?? QUALIFICATION_VERIFICATION_SCHEMA,
      }),
    );
  } else if (result.ok) {
    out(
      `OK qualified=${String(result.summary.qualified)} canonicalEligible=${String(
        result.summary.canonicalEligible,
      )} tracks=${result.summary.tracks} receipts=${result.summary.receiptsVerified}/${
        result.summary.receiptsDeclared
      } allowed=${result.allowedClaims.length} blocked=${result.blockedClaims.length}${
        thresholdResult !== undefined ? ` thresholds=${thresholdResult.ok ? "ok" : "invalid"}` : ""
      }`,
    );
  } else {
    err(
      `INVALID (${result.errors.length} errors): ${result.errors
        .map((issue) => issue.code)
        .join(", ")}`,
    );
  }
  return {
    exitCode: result.exitCode,
    result,
    ...(thresholdResult !== undefined ? { thresholdResult } : {}),
  };
}

if (import.meta.main) {
  process.exit(runVerifyQualificationCli().exitCode);
}
