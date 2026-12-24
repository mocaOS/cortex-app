#!/usr/bin/env bun
/**
 * Cold offline verification rehearsal (W55 §7).
 *
 * Builds a valid reproduction bundle plus its `benchmark-manifest@1` and
 * `cortex/reproduction-submission@1` receipts inside a fresh isolated temp
 * directory, disables `fetch`, and verifies everything through the local
 * bundle and submission verifiers. No network, no package installation, no
 * npm registry access and no writes to tracked repository files.
 *
 * With child mode (default) it also spawns `bun --no-env-file` on a tiny temp
 * script under a sanitized environment (`env -i`-style HOME/TMPDIR/PATH/LANG/
 * TZ/NO_COLOR) to prove a cold process can verify the bundle offline.
 */

import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  verifyBenchmarkManifest,
  type VerifyBenchmarkManifestResult,
} from "../credibility/src/manifest.ts";
import {
  buildReproductionBundle,
  buildReproductionSubmission,
  verifyReproductionBundleFile,
  type ReproductionBundleVerificationResult,
} from "./src/bundle-w55.ts";
import {
  verifySubmissionDirectory,
  type SubmissionVerificationResult,
} from "./verify-submission.ts";

export interface ColdOfflineRehearsalOptions {
  /** Repository root containing `evals/`; defaults to this module's tree. */
  repoRoot?: string;
  /** Parent directory for the isolated workspace; defaults to `tmpdir()`. */
  tempParent?: string;
  /** Keep the isolated directory for inspection instead of deleting it. */
  keepTemp?: boolean;
  /** Spawn a sanitized cold child process in addition to in-process checks. */
  runChild?: boolean;
  /** Bundle mode to rehearse; defaults to the noncanonical fixture bundle. */
  mode?: "fixture" | "canonical";
}

export interface ColdOfflineRehearsalResult {
  ok: boolean;
  mode: "fixture" | "canonical";
  tempDir: string;
  kept: boolean;
  networkCalls: number;
  childNetworkCalls: number;
  childExitCode: number | null;
  childOk: boolean;
  childOutput: string;
  files: string[];
  filesUnchanged: boolean;
  bundleVerification: ReproductionBundleVerificationResult;
  submissionVerification: SubmissionVerificationResult;
  manifestVerification: VerifyBenchmarkManifestResult;
  checks: {
    bundleOk: boolean;
    submissionOk: boolean;
    manifestOk: boolean;
    zeroNetwork: boolean;
    filesUnchanged: boolean;
    isolatedTempDir: boolean;
    sanitizedChildOk: boolean;
  };
}

const COLD_CHILD_SCRIPT = `
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

let networkCalls = 0;
globalThis.fetch = (async () => {
  networkCalls += 1;
  throw new Error("network disabled in cold offline child");
}) as unknown as typeof fetch;

const repoRoot = process.env.COLD_REHEARSAL_REPO_ROOT;
if (!repoRoot) throw new Error("missing COLD_REHEARSAL_REPO_ROOT");
const bundleMod = await import(
  pathToFileURL(repoRoot + "/evals/reproduce/src/bundle-w55.ts").href
);
const submissionMod = await import(
  pathToFileURL(repoRoot + "/evals/reproduce/verify-submission.ts").href
);
const manifestMod = await import(
  pathToFileURL(repoRoot + "/evals/credibility/src/manifest.ts").href
);

const bundle = JSON.parse(readFileSync("reproduction-bundle.json", "utf8"));
const bundleVerification = bundleMod.verifyReproductionBundle(bundle);
const submissionVerification = submissionMod.verifySubmissionDirectory(process.cwd());
const manifestVerification = manifestMod.verifyBenchmarkManifest(bundle.manifest);
const ok =
  bundleVerification.ok &&
  submissionVerification.ok &&
  manifestVerification.ok &&
  networkCalls === 0;
console.log(
  JSON.stringify({
    ok,
    networkCalls,
    bundleOk: bundleVerification.ok,
    submissionOk: submissionVerification.ok,
    manifestOk: manifestVerification.ok,
    bundleErrors: bundleVerification.errors.slice(0, 5),
    submissionErrors: submissionVerification.errors.slice(0, 5),
  }),
);
process.exit(ok ? 0 : 1);
`;

export function runColdOfflineRehearsal(
  options: ColdOfflineRehearsalOptions = {},
): ColdOfflineRehearsalResult {
  const repoRoot = resolve(options.repoRoot ?? resolve(import.meta.dir, "../.."));
  const mode = options.mode ?? "fixture";
  const tempParent = resolve(options.tempParent ?? tmpdir());
  mkdirSync(tempParent, { recursive: true });
  const tempDir = mkdtempSync(join(tempParent, "cortex-w55-cold-"));
  const homeDir = join(tempDir, "home");
  const childTmpDir = join(tempDir, "tmp");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(childTmpDir, { recursive: true });

  const bundle = buildReproductionBundle({ mode });
  const bundlePath = join(tempDir, "reproduction-bundle.json");
  const manifestPath = join(tempDir, "manifest.json");
  const submissionPath = join(tempDir, "submission.json");
  const childScriptPath = join(tempDir, "cold-check.ts");

  writeFileSync(bundlePath, `${JSON.stringify(bundle, null, 2)}\n`, "utf8");
  writeFileSync(manifestPath, `${JSON.stringify(bundle.manifest, null, 2)}\n`, "utf8");
  writeFileSync(
    submissionPath,
    `${JSON.stringify(buildReproductionSubmission(bundle.manifest), null, 2)}\n`,
    "utf8",
  );
  writeFileSync(childScriptPath, COLD_CHILD_SCRIPT, "utf8");

  const trackedFiles = [bundlePath, manifestPath, submissionPath, childScriptPath];
  const before = trackedFiles.map((file) => readFileSync(file, "utf8"));

  let networkCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    networkCalls += 1;
    throw new Error("network disabled in cold offline rehearsal");
  }) as unknown as typeof fetch;
  let bundleVerification: ReproductionBundleVerificationResult;
  let submissionVerification: SubmissionVerificationResult;
  let manifestVerification: VerifyBenchmarkManifestResult;
  try {
    bundleVerification = verifyReproductionBundleFile(bundlePath);
    submissionVerification = verifySubmissionDirectory(tempDir);
    manifestVerification = verifyBenchmarkManifest(bundle.manifest);
  } finally {
    globalThis.fetch = originalFetch;
  }

  let childExitCode: number | null = null;
  let childNetworkCalls = 0;
  let childOk = true;
  let childOutput = "";
  if (options.runChild !== false) {
    const childEnv: Record<string, string> = {
      HOME: homeDir,
      TMPDIR: childTmpDir,
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      LANG: "C.UTF-8",
      TZ: "UTC",
      NO_COLOR: "1",
      COLD_REHEARSAL_REPO_ROOT: repoRoot,
    };
    const spawn = spawnSync(
      process.execPath,
      ["--no-env-file", childScriptPath],
      {
        cwd: tempDir,
        env: childEnv,
        encoding: "utf8",
        timeout: 30_000,
        killSignal: "SIGKILL",
      },
    );
    childExitCode = spawn.status;
    childOutput = `${spawn.stdout ?? ""}${spawn.stderr ?? ""}`.trim();
    const lines = (spawn.stdout ?? "")
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    let parsed: Record<string, unknown> | undefined;
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      try {
        const candidate = JSON.parse(lines[index]!) as unknown;
        if (typeof candidate === "object" && candidate !== null) {
          parsed = candidate as Record<string, unknown>;
          break;
        }
      } catch {
        // keep scanning earlier lines
      }
    }
    if (typeof parsed?.networkCalls === "number") {
      childNetworkCalls = parsed.networkCalls;
    }
    childOk =
      spawn.status === 0 &&
      parsed?.ok === true &&
      childNetworkCalls === 0 &&
      spawn.signal === null;
  }

  const after = trackedFiles.map((file) => readFileSync(file, "utf8"));
  const filesUnchanged = before.every((text, index) => text === after[index]);
  const isolatedTempDir = tempDir.startsWith(tempParent);
  const checks = {
    bundleOk: bundleVerification.ok,
    submissionOk: submissionVerification.ok,
    manifestOk: manifestVerification.ok,
    zeroNetwork: networkCalls === 0 && childNetworkCalls === 0,
    filesUnchanged,
    isolatedTempDir,
    sanitizedChildOk: childOk,
  };
  const ok =
    checks.bundleOk &&
    checks.submissionOk &&
    checks.manifestOk &&
    checks.zeroNetwork &&
    checks.filesUnchanged &&
    checks.isolatedTempDir &&
    checks.sanitizedChildOk;
  const kept = options.keepTemp === true;
  if (!kept) {
    rmSync(tempDir, { recursive: true, force: true });
  }
  return {
    ok,
    mode,
    tempDir,
    kept,
    networkCalls,
    childNetworkCalls,
    childExitCode,
    childOk,
    childOutput,
    files: trackedFiles.map((file) => file.slice(tempDir.length + 1)),
    filesUnchanged,
    bundleVerification,
    submissionVerification,
    manifestVerification,
    checks,
  };
}

function parseArgs(argv: readonly string[]): {
  json: boolean;
  keep: boolean;
  runChild: boolean;
  mode: "fixture" | "canonical";
} {
  const json = argv.includes("--json");
  const keep = argv.includes("--keep");
  const runChild = !argv.includes("--no-child");
  const modeIndex = argv.indexOf("--mode");
  const modeRaw = modeIndex >= 0 ? argv[modeIndex + 1] : "fixture";
  if (modeRaw !== "fixture" && modeRaw !== "canonical") {
    throw new Error("--mode must be fixture or canonical");
  }
  return { json, keep, runChild, mode: modeRaw };
}

if (import.meta.main) {
  try {
    const parsed = parseArgs(process.argv.slice(2));
    const result = runColdOfflineRehearsal({
      keepTemp: parsed.keep,
      runChild: parsed.runChild,
      mode: parsed.mode,
    });
    if (parsed.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stdout.write(
        `${result.ok ? "PASS" : "FAIL"}: cold offline rehearsal (${result.mode}) in ${result.tempDir}\n` +
          `  checks: ${JSON.stringify(result.checks)}\n` +
          `  networkCalls=${result.networkCalls} childNetworkCalls=${result.childNetworkCalls} childExitCode=${String(result.childExitCode)}\n`,
      );
      for (const issue of result.bundleVerification.errors.slice(0, 10)) {
        process.stdout.write(`  bundle error: ${issue.code}: ${issue.message}\n`);
      }
      for (const issue of result.submissionVerification.errors.slice(0, 10)) {
        process.stdout.write(`  submission error: ${issue.code}: ${issue.message}\n`);
      }
    }
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    process.stderr.write(
      `error: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 2;
  }
}
