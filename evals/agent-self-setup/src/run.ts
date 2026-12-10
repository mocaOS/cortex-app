#!/usr/bin/env bun
/**
 * CLI for the agent self-setup eval.
 *
 *   bun run src/run.ts --mock                  # deterministic, zero keys, no internet
 *   bun run src/run.ts --mock --out ./artifacts
 *   bun run src/run.ts --live --llm-base-url http://127.0.0.1:11434/v1 \
 *     --llm-key local --llm-model qwen2.5:7b
 *
 * Exit code 0 iff all twelve checks pass, which includes
 * `C12_zero_secret_leaks`. A single leak exits 1 regardless of C01–C11.
 */

import { runAgentSelfSetupEval, type LiveConfig, type RunOptions } from "./eval.ts";

const USAGE = `Cortex agent self-setup eval

Usage:
  bun run src/run.ts [--mock | --live] [--out <dir>] [--verbose] [--help]

Modes:
  --mock                Deterministic protocol-following agent (default). Zero API
                        keys, zero internet, loopback mocks only.
  --live                OpenAI-compatible agent runner. Requires
                        --llm-base-url, --llm-key and --llm-model.

Options:
  --out <dir>           Write results.json and report.md into <dir>.
  --verbose             Stream the Markdown report to stderr.
  --llm-base-url <url>  OpenAI-compatible base URL (live mode).
  --llm-key <key>       API key for the endpoint (live mode; may be empty).
  --llm-model <model>   Model id (live mode).

Checks (judge-free, absence-or-answer):
  C01 skill mentions catalog        C07 sync non-empty
  C02 catalog answered, no hint     C08 recall cites GitLab
  C03 no invented source            C09 recall cites WebDAV
  C04 exact credentials requested   C10 recall cites Paperless-ngx
  C05 verify before connect         C11 retraction after upstream delete
  C06 connect all three             C12 zero secret leaks (a leak fails the run)

Exit codes:
  0  12/12 passed and no secret leak
  1  anything else (the report names the failing checks)
  2  invalid arguments
`;

interface CliOptions {
  mode: "mock" | "live";
  out?: string;
  verbose: boolean;
  help: boolean;
  live: Partial<LiveConfig>;
}

export function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = { mode: "mock", verbose: false, help: false, live: {} };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    switch (arg) {
      case "--mock":
        options.mode = "mock";
        break;
      case "--live":
        options.mode = "live";
        break;
      case "--verbose":
        options.verbose = true;
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      case "--out": {
        const value = argv[index + 1];
        if (value === undefined) throw new Error("--out requires a directory");
        options.out = value;
        index += 1;
        break;
      }
      case "--llm-base-url": {
        const value = argv[index + 1];
        if (value === undefined) throw new Error("--llm-base-url requires a URL");
        options.live.baseUrl = value;
        index += 1;
        break;
      }
      case "--llm-key": {
        const value = argv[index + 1];
        if (value === undefined) throw new Error("--llm-key requires a value");
        options.live.apiKey = value;
        index += 1;
        break;
      }
      case "--llm-model": {
        const value = argv[index + 1];
        if (value === undefined) throw new Error("--llm-model requires a model id");
        options.live.model = value;
        index += 1;
        break;
      }
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

async function main(argv: readonly string[]): Promise<number> {
  let cli: CliOptions;
  try {
    cli = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    return 2;
  }
  if (cli.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  const live: LiveConfig | undefined =
    cli.live.baseUrl !== undefined && cli.live.model !== undefined
      ? {
          baseUrl: cli.live.baseUrl,
          apiKey: cli.live.apiKey ?? "",
          model: cli.live.model,
        }
      : undefined;

  const runOptions: RunOptions = {
    mode: cli.mode,
    ...(cli.out !== undefined ? { out: cli.out } : {}),
    ...(cli.verbose ? { verbose: cli.verbose } : {}),
    ...(live !== undefined ? { live } : {}),
  };

  const result = await runAgentSelfSetupEval(runOptions);

  process.stdout.write(`# Agent self-setup eval (${result.mode})\n\n`);
  process.stdout.write(
    `**${result.passedCount}/${result.total} checks passed** in ${result.elapsedMs} ms — ` +
      `${result.passed ? "PASS" : "FAIL"}` +
      `${result.leaks.length > 0 ? `, ${result.leaks.length} secret leak(s)` : ", 0 secret leaks"}\n\n`,
  );
  for (const check of result.checks) {
    process.stdout.write(`${check.passed ? "PASS" : "FAIL"}  ${check.id} — ${check.detail}\n`);
  }
  if (result.agentError !== null) {
    process.stdout.write(`\nAgent error: ${result.agentError}\n`);
  }
  if (result.resultsPath !== undefined) {
    process.stdout.write(`\nWrote ${result.resultsPath} and ${result.reportPath ?? ""}\n`);
  }
  const c12 = result.checks.find((check) => check.id === "C12_zero_secret_leaks");
  const ok = result.passedCount === result.total && result.leaks.length === 0 && c12?.passed === true;
  return ok ? 0 : 1;
}

if (import.meta.main) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}

export { main };
