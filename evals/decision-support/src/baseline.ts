#!/usr/bin/env bun
/**
 * Ordinary-recall baseline receipt over the full W50 development corpus.
 *
 * Command:
 *   bun --no-env-file run evals/decision-support/src/baseline.ts --out <path>
 *
 * The default path uses the real zero-key CortexEngine ordinary-recall
 * adapter on every development question. A pure `ordinaryRecall` seam keeps
 * tests small and deterministic. Per-case outcomes explicitly record
 * unavailable candidate-stage data (`candidate_set`) and resolution state.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { loadDefaultFixtureCorpus } from "./fixtures.ts";
import {
  buildBaselineReceipt,
  DECISION_SUPPORT_BASELINE_COMMAND,
  type DecisionSupportBaselineReceipt,
} from "./manifest.ts";
import { runDecisionSupportEvaluation, type DecisionSupportRunResult } from "./runner.ts";
import type {
  DecisionInput,
  DecisionLabel,
  OrdinaryRecallFn,
} from "./types.ts";

export interface BaselineOptions {
  inputs: readonly DecisionInput[];
  labels: readonly DecisionLabel[];
  split?: "dev" | "all";
  ci?: boolean;
  ordinaryRecall?: (input: DecisionInput) => OrdinaryRecallFn | Promise<OrdinaryRecallFn>;
  generatedAt?: string;
  command?: string;
}

export async function runDecisionSupportBaseline(
  options: BaselineOptions,
): Promise<{ result: DecisionSupportRunResult; receipt: DecisionSupportBaselineReceipt }> {
  const result = await runDecisionSupportEvaluation({
    inputs: options.inputs,
    labels: options.labels,
    adapterKind: "ordinary",
    split: options.split ?? "dev",
    ci: options.ci ?? true,
    ...(options.ordinaryRecall !== undefined
      ? { ordinaryRecall: options.ordinaryRecall }
      : {}),
    ...(options.generatedAt !== undefined ? { generatedAt: options.generatedAt } : {}),
  });
  const receipt = buildBaselineReceipt(result.report, {
    ...(options.command !== undefined ? { command: options.command } : {}),
  });
  return { result, receipt };
}

export async function runDefaultDecisionSupportBaseline(
  options: {
    split?: "dev" | "all";
    ci?: boolean;
    generatedAt?: string;
  } = {},
): Promise<DecisionSupportBaselineReceipt> {
  const corpus = await loadDefaultFixtureCorpus();
  if (corpus.issues.length > 0) {
    throw new Error(
      `decision-support corpus invalid: ${corpus.issues
        .slice(0, 12)
        .map((issue) => `${issue.path}: ${issue.message}`)
        .join("; ")}`,
    );
  }
  const { receipt } = await runDecisionSupportBaseline({
    inputs: corpus.inputs,
    labels: corpus.labels,
    ...(options.split !== undefined ? { split: options.split } : {}),
    ...(options.ci !== undefined ? { ci: options.ci } : {}),
    ...(options.generatedAt !== undefined ? { generatedAt: options.generatedAt } : {}),
  });
  return receipt;
}

export const BASELINE_USAGE = [
  "Usage: bun --no-env-file run evals/decision-support/src/baseline.ts [options]",
  "",
  "Runs the ordinary-recall baseline over every loaded development question",
  "and emits a cortex/decision-support-baseline@1 receipt.",
  "",
  "  --out <path>   Write the baseline receipt JSON to this path as well as stdout",
  "  --split <dev|all>  Requested split (default: dev = all 120 questions)",
  "  --no-ci        Omit the deterministic +ci gate mode label",
  "  --help         Show this help",
].join("\n");

export interface BaselineCliDependencies {
  loadCorpus?: typeof loadDefaultFixtureCorpus;
  ordinaryRecall?: (input: DecisionInput) => OrdinaryRecallFn | Promise<OrdinaryRecallFn>;
  now?: () => Date;
}

export function parseBaselineCliArgs(argv: readonly string[]): {
  out?: string;
  split: "dev" | "all";
  ci: boolean;
  help: boolean;
} {
  const options: { out?: string; split: "dev" | "all"; ci: boolean; help: boolean } = {
    split: "dev",
    ci: true,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--ci") {
      options.ci = true;
    } else if (arg === "--no-ci") {
      options.ci = false;
    } else if (arg === "--split") {
      const value = argv[index + 1];
      index += 1;
      if (value !== "dev" && value !== "all") {
        throw new Error(`invalid --split value ${String(value)}; expected dev or all`);
      }
      options.split = value;
    } else if (arg === "--out") {
      const value = argv[index + 1];
      index += 1;
      if (!value) throw new Error("--out requires a path");
      options.out = value;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

export async function runBaselineCli(
  argv: readonly string[],
  dependencies: BaselineCliDependencies = {},
): Promise<{ exitCode: number; payload: unknown }> {
  let options: { out?: string; split: "dev" | "all"; ci: boolean; help: boolean };
  try {
    options = parseBaselineCliArgs(argv);
  } catch (error) {
    return {
      exitCode: 2,
      payload: { status: "error", error: error instanceof Error ? error.message : String(error) },
    };
  }
  if (options.help) return { exitCode: 0, payload: { usage: BASELINE_USAGE } };
  try {
    const corpus = await (dependencies.loadCorpus ?? loadDefaultFixtureCorpus)();
    if (corpus.issues.length > 0) {
      return {
        exitCode: 2,
        payload: { status: "error", issues: corpus.issues },
      };
    }
    const { receipt } = await runDecisionSupportBaseline({
      inputs: corpus.inputs,
      labels: corpus.labels,
      split: options.split,
      ci: options.ci,
      ...(dependencies.ordinaryRecall !== undefined
        ? { ordinaryRecall: dependencies.ordinaryRecall }
        : {}),
      ...(dependencies.now !== undefined
        ? { generatedAt: dependencies.now().toISOString() }
        : {}),
      command: DECISION_SUPPORT_BASELINE_COMMAND,
    });
    if (options.out !== undefined) {
      const outPath = resolve(process.cwd(), options.out);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
    }
    return { exitCode: 0, payload: receipt };
  } catch (error) {
    return {
      exitCode: 2,
      payload: { status: "error", error: error instanceof Error ? error.message : String(error) },
    };
  }
}

async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const result = await runBaselineCli(argv);
  process.stdout.write(`${JSON.stringify(result.payload, null, 2)}\n`);
  return result.exitCode;
}

if (import.meta.main) {
  const code = await main();
  process.exit(code);
}
