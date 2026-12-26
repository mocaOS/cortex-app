/**
 * Offline tests for the clean qualification verifier CLI, re-export index,
 * synthetic verifier controls and Spec 24 §2 row readiness matrix.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import * as index from "../src/index.ts";
import {
  REQUIRED_VERIFIER_CONTROL_IDS,
  runQualificationVerifierControls,
  writeSyntheticQualificationBundle,
} from "../src/qualification-controls.ts";
import {
  EXPLICIT_MISSING_PREREQUISITE_IDS,
  buildSpec24ScorecardReadiness,
} from "../src/qualification-readiness.ts";
import {
  QUALIFICATION_VERIFICATION_SCHEMA,
  verifyQualificationBundle,
} from "../src/p62-verifier.ts";
import { SPEC24_ROW_IDS } from "../src/p62-replay-kit.ts";
import {
  VERIFY_QUALIFICATION_USAGE,
  parseVerifyQualificationArgs,
  runVerifyQualificationCli,
} from "../src/verify-qualification.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const TMP_ROOT = existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir();
const roots: string[] = [];

function tempRoot(prefix: string): string {
  const dir = mkdtempSync(join(TMP_ROOT, prefix));
  roots.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

describe("clean qualification verifier CLI", () => {
  test("parses <bundle-dir> --json and rejects invalid shapes", () => {
    const parsed = parseVerifyQualificationArgs(["/tmp/bundle", "--json"], REPO_ROOT);
    expect(parsed).toEqual({
      bundleDir: "/tmp/bundle",
      json: true,
      help: false,
    });
    expect(parseVerifyQualificationArgs(["--help"]).help).toBe(true);
    expect(() => parseVerifyQualificationArgs([])).toThrow(/bundle directory is required/u);
    expect(() => parseVerifyQualificationArgs(["--wat", "/tmp/b"])).toThrow(/unknown flag/u);
    expect(() =>
      parseVerifyQualificationArgs(["/tmp/a", "/tmp/b"]),
    ).toThrow(/unexpected extra positional argument/u);
  });

  test("accepts a valid clean bundle with --json and exits 0 offline", () => {
    const root = tempRoot("cortex-verify-cli-");
    const bundleDir = join(root, "valid");
    writeSyntheticQualificationBundle(bundleDir);

    const stdout: string[] = [];
    const stderr: string[] = [];
    const outcome = runVerifyQualificationCli([bundleDir, "--json"], {
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
    });
    expect(outcome.exitCode).toBe(0);
    expect(stderr).toEqual([]);
    const parsed = JSON.parse(stdout.join("\n")) as Record<string, any>;
    expect(parsed.schema).toBe(QUALIFICATION_VERIFICATION_SCHEMA);
    expect(parsed.ok).toBe(true);
    expect(parsed.exitCode).toBe(0);
    expect(parsed.errors).toEqual([]);
    expect(parsed.summary.qualified).toBe(true);
    expect(parsed.summary.canonicalEligible).toBe(true);

    const humanOut: string[] = [];
    const human = runVerifyQualificationCli([bundleDir], {
      stdout: (line) => humanOut.push(line),
      stderr: () => {},
    });
    expect(human.exitCode).toBe(0);
    expect(humanOut.join("\n")).toContain("OK qualified=true");

    const processRun = spawnSync(
      process.execPath,
      [
        "--no-env-file",
        "run",
        join(REPO_ROOT, "evals/reproduce/src/verify-qualification.ts"),
        bundleDir,
        "--json",
      ],
      { cwd: REPO_ROOT, encoding: "utf8", timeout: 60_000 },
    );
    expect(processRun.status).toBe(0);
    const processJson = JSON.parse(processRun.stdout) as Record<string, any>;
    expect(processJson.ok).toBe(true);
    expect(processJson.schema).toBe(QUALIFICATION_VERIFICATION_SCHEMA);
  });

  test("reports INVALID and exits 1 for a tampered bundle", () => {
    const root = tempRoot("cortex-verify-invalid-");
    const bundleDir = join(root, "tampered");
    const bundle = writeSyntheticQualificationBundle(bundleDir);
    const manifestPath = join(bundleDir, "manifest.json");
    const tampered = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, any>;
    tampered.scorecard[0].reason = "edited after sealing";
    writeFileSync(manifestPath, `${JSON.stringify(tampered, null, 2)}\n`);

    const stdout: string[] = [];
    const stderr: string[] = [];
    const outcome = runVerifyQualificationCli([bundleDir, "--json"], {
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
    });
    expect(outcome.exitCode).toBe(1);
    const parsed = JSON.parse(stdout.join("\n")) as Record<string, any>;
    expect(parsed.ok).toBe(false);
    expect(parsed.errors.map((issue: any) => issue.code)).toContain(
      "manifest_hash_mismatch",
    );

    const humanErr: string[] = [];
    const human = runVerifyQualificationCli([bundleDir], {
      stdout: () => {},
      stderr: (line) => humanErr.push(line),
    });
    expect(human.exitCode).toBe(1);
    expect(humanErr.join("\n")).toContain("INVALID");

    const missing = runVerifyQualificationCli([join(root, "missing"), "--json"], {
      stdout: () => {},
      stderr: () => {},
    });
    expect(missing.exitCode).toBe(1);
    expect(missing.result?.summary.bundleId).toBeNull();
    expect(missing.result?.errors.map((issue) => issue.code)).toContain(
      "manifest_missing",
    );

    const usageOut: string[] = [];
    const usageErr: string[] = [];
    const usage = runVerifyQualificationCli([], {
      stdout: (line) => usageOut.push(line),
      stderr: (line) => usageErr.push(line),
    });
    expect(usage.exitCode).toBe(2);
    expect(usageErr.join("\n")).toContain("bundle directory is required");
    expect(usageErr.join("\n")).toContain("--json");
    expect(usageOut).toEqual([]);

    const helpOut: string[] = [];
    const help = runVerifyQualificationCli(["--help"], {
      stdout: (line) => helpOut.push(line),
      stderr: () => {},
    });
    expect(help.exitCode).toBe(0);
    expect(helpOut.join("\n")).toBe(VERIFY_QUALIFICATION_USAGE);
    expect(helpOut.join("\n")).toContain("verify-qualification.ts <bundle-dir> [--json]");
  });
});

describe("qualification controls and readiness", () => {
  test("re-exports verifier and replay-kit symbols from evals/reproduce/src/index.ts", () => {
    expect(typeof index.verifyQualificationBundle).toBe("function");
    expect(typeof index.buildReplayKitManifest).toBe("function");
    expect(typeof index.renderPublicSafeScorecardMarkdown).toBe("function");
    expect(typeof index.scanForPublicLeaks).toBe("function");
    expect(typeof index.runQualificationVerifierControls).toBe("function");
    expect(typeof index.buildSpec24ScorecardReadiness).toBe("function");
    expect(typeof index.runVerifyQualificationCli).toBe("function");
    expect(index.QUALIFICATION_VERIFICATION_SCHEMA).toBe(
      "cortex/qualification-verification@1",
    );
  });

  test("accepts a clean synthetic bundle and rejects every invalid control", () => {
    const report = runQualificationVerifierControls();
    expect(report.schema).toBe("cortex/qualification-verifier-controls@1");
    expect(report.ok).toBe(true);
    expect(report.validBundle.ok).toBe(true);
    expect(report.validBundle.exitCode).toBe(0);
    expect(report.validBundle.qualified).toBe(true);
    expect(report.validBundle.canonicalEligible).toBe(true);
    expect(report.validBundle.errors).toBe(0);
    expect(report.validBundle.tracks).toBe(1);
    expect(report.validBundle.receiptsDeclared).toBe(2);
    expect(report.validBundle.receiptsVerified).toBe(2);
    expect(report.allInvalidRejected).toBe(true);
    expect(report.allRequiredControlsCovered).toBe(true);
    expect(report.missingControlIds).toEqual([]);
    expect(report.requiredControlIds).toEqual([...REQUIRED_VERIFIER_CONTROL_IDS]);
    expect(report.controls.map((control) => control.id)).toEqual([
      ...REQUIRED_VERIFIER_CONTROL_IDS,
    ]);
    for (const control of report.controls) {
      expect(control.ok).toBe(false);
      expect(control.exitCode).toBe(1);
      expect(control.rejected).toBe(true);
      expect(control.expectedReasonPresent).toBe(true);
      expect(control.observedReasonCodes).toContain(control.expectedReasonCode);
      expect(control.allowedClaims).toEqual([]);
    }
    const byId = new Map(report.controls.map((control) => [control.id, control]));
    expect(byId.get("missing_receipt")?.expectedReasonCode).toBe("missing_suite_receipt");
    expect(byId.get("altered_file_hash")?.expectedReasonCode).toBe("altered_file_hash");
    expect(byId.get("mock_receipt_claimed_canonical")?.expectedReasonCode).toBe(
      "mock_receipt_claimed_canonical",
    );
    expect(byId.get("degraded_fallback_marked_healthy")?.expectedReasonCode).toBe(
      "degraded_fallback_marked_healthy",
    );
    expect(byId.get("mixed_commit_digest")?.expectedReasonCode).toBe(
      "mixed_commit_digest",
    );
    expect(byId.get("mixed_model_provider")?.expectedReasonCode).toBe(
      "mixed_model_provider",
    );
    expect(byId.get("duplicate_query_id")?.expectedReasonCode).toBe(
      "duplicate_query_id",
    );
    expect(byId.get("missing_query_id")?.expectedReasonCode).toBe("missing_query_id");
    expect(byId.get("split_hash_mismatch")?.expectedReasonCode).toBe(
      "split_hash_mismatch",
    );
    expect(byId.get("stale_split_hash")?.expectedReasonCode).toBe("stale_split_hash");
    expect(byId.get("secret_leak")?.expectedReasonCode).toBe("secret_leak");
    expect(byId.get("private_path_leak")?.expectedReasonCode).toBe(
      "private_path_leak",
    );

    const root = tempRoot("cortex-synthetic-valid-");
    const bundleDir = join(root, "bundle");
    writeSyntheticQualificationBundle(bundleDir);
    const direct = verifyQualificationBundle(bundleDir);
    expect(direct.ok).toBe(true);
    expect(direct.summary.qualified).toBe(true);
  });

  test("enumerates every Spec 24 §2 row with explicit missing prerequisites", () => {
    const readiness = buildSpec24ScorecardReadiness({ candidateRoot: REPO_ROOT });
    expect(readiness.schema).toBe("cortex/spec24-scorecard-readiness@1");
    expect(readiness.ok).toBe(true);
    expect(readiness.allSpec24RowsEnumerated).toBe(true);
    expect(readiness.explicitMissingPrerequisitesNamed).toBe(true);
    expect(readiness.rows).toHaveLength(SPEC24_ROW_IDS.length);
    expect(readiness.rows.map((row) => row.id)).toEqual([...SPEC24_ROW_IDS]);
    for (const row of readiness.rows) {
      expect(row.status).toBe(row.disposition);
      expect(["available_local", "unmeasured_missing_prerequisite"]).toContain(
        row.status,
      );
      if (row.status === "available_local") {
        expect(row.missingPrerequisites).toEqual([]);
        expect(row.localEvidence.length).toBeGreaterThan(0);
      } else {
        expect(row.missingPrerequisites.length).toBeGreaterThan(0);
        expect(row.missingPrerequisiteLabels).toHaveLength(
          row.missingPrerequisites.length,
        );
        expect(row.reason).toContain("unmeasured_missing_prerequisite");
      }
    }
    expect(readiness.counts.total).toBe(SPEC24_ROW_IDS.length);
    expect(
      readiness.counts.availableLocal +
        readiness.counts.unmeasuredMissingPrerequisite,
    ).toBe(SPEC24_ROW_IDS.length);
    expect(readiness.counts.availableLocal).toBeGreaterThan(0);
    expect(readiness.counts.unmeasuredMissingPrerequisite).toBeGreaterThan(0);
    const descriptorIds = readiness.missingPrerequisites.map((entry) => entry.id);
    expect(descriptorIds).toEqual(
      expect.arrayContaining([...EXPLICIT_MISSING_PREREQUISITE_IDS]),
    );
    const text = readiness.rows
      .flatMap((row) => row.missingPrerequisiteLabels)
      .concat(readiness.missingPrerequisites.map((entry) => entry.label))
      .join(" | ");
    expect(text).toContain("live model roles");
    expect(text).toContain("NFCorpus full dataset");
    expect(text).toContain("LongMemEval-S full dataset");
    expect(text).toContain("human participant");
    expect(text).toContain("assistive-technology");
    expect(text).toContain("outside clean-machine replication");
    expect(text).not.toMatch(/\bWave\s+\d+|TODO|competitor/iu);
  });
});
