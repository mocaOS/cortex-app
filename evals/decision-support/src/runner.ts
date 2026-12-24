import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  adaptResolutionResponse,
  cortexResolutionAdapter,
  createCortexOrdinaryRecallBackend,
  ordinaryRecallAdapter,
} from "./adapters.ts";
import {
  DECISION_SUPPORT_ROOT,
  indexLabelsById,
  loadDefaultFixtureCorpus,
  type LoadedFixtureCorpus,
} from "./fixtures.ts";
import {
  aggregateDecisionReport,
  scoreCase,
  type DecisionCaseScore,
  type DecisionSupportReport,
} from "./scorer.ts";
import {
  buildSplit,
  selectCiSubset,
  splitInputs,
  validateSplit,
  type BuildSplitOptions,
  type DecisionSplit,
} from "./split.ts";
import {
  DECISION_SUPPORT_REPORT_SCHEMA,
  type CandidateAdapter,
  type DecisionCandidate,
  type DecisionGateThresholds,
  type DecisionInput,
  type DecisionLabel,
  type OrdinaryRecallFn,
  type ResolutionResponseLike,
} from "./types.ts";
import { validateCorpus } from "./validation.ts";

export type AdapterKind = "auto" | "ordinary" | "resolution";

export interface DecisionSupportRunOptions {
  inputs: readonly DecisionInput[];
  labels: readonly DecisionLabel[];
  adapter?: CandidateAdapter;
  adapterKind?: AdapterKind;
  split?: "dev" | "test" | "all";
  /** Gate mode label/flag; selection still covers the full requested split. */
  ci?: boolean;
  /** Use the fixed deterministic CI subset of the requested split. */
  ciSubset?: boolean;
  ciSubsetSize?: number;
  splitOptions?: BuildSplitOptions;
  thresholds?: DecisionGateThresholds;
  generatedAt?: string;
  validateCoordinates?: boolean;
  /** Pure ordinary-recall seam (defaults to the zero-key CortexEngine backend). */
  ordinaryRecall?: (input: DecisionInput) => OrdinaryRecallFn | Promise<OrdinaryRecallFn>;
}

export interface DecisionSupportRunResult {
  report: DecisionSupportReport;
  split: DecisionSplit;
  selectedInputs: DecisionInput[];
  selectedLabels: DecisionLabel[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorCandidate(adapter: string, error: unknown): DecisionCandidate {
  return {
    adapter,
    status: "error",
    state: "error",
    reason: "adapter_error",
    instruction: false,
    raw: { error: error instanceof Error ? error.message : String(error) },
  };
}

async function candidateForInput(
  input: DecisionInput,
  options: DecisionSupportRunOptions,
): Promise<DecisionCandidate> {
  const kind = options.adapterKind ?? "auto";
  if (options.adapter) {
    try {
      return await options.adapter(input);
    } catch (error) {
      return errorCandidate("injected", error);
    }
  }
  const hasResolution = isRecord(input.resolutionResponse);
  if (kind === "resolution" || (kind === "auto" && hasResolution)) {
    if (hasResolution) {
      try {
        return adaptResolutionResponse(
          input,
          input.resolutionResponse as ResolutionResponseLike,
        );
      } catch (error) {
        return errorCandidate("resolution", error);
      }
    }
    try {
      return await cortexResolutionAdapter(input);
    } catch (error) {
      return errorCandidate("resolution", error);
    }
  }
  if (kind === "auto") {
    try {
      return await cortexResolutionAdapter(input);
    } catch (error) {
      return errorCandidate("resolution", error);
    }
  }
  try {
    const backend =
      options.ordinaryRecall !== undefined
        ? await options.ordinaryRecall(input)
        : await createCortexOrdinaryRecallBackend(input);
    return await ordinaryRecallAdapter(input, backend);
  } catch (error) {
    return errorCandidate("ordinary_recall", error);
  }
}

/** Run the evaluator against injected or default-loaded fixtures. */
export async function runDecisionSupportEvaluation(
  options: DecisionSupportRunOptions,
): Promise<DecisionSupportRunResult> {
  const validationIssues = validateCorpus(options.inputs, options.labels, {
    requireFixtureCoordinates: options.validateCoordinates ?? false,
  });
  if (validationIssues.length > 0) {
    throw new Error(
      `decision-support corpus invalid: ${validationIssues
        .slice(0, 12)
        .map((issue) => `${issue.path}: ${issue.message}`)
        .join("; ")}`,
    );
  }
  const splitPlan = buildSplit(options.inputs, options.labels, options.splitOptions);
  const splitIssues = validateSplit(splitPlan, options.inputs, options.labels);
  if (splitIssues.length > 0) {
    throw new Error(
      `decision-support split invalid: ${splitIssues
        .slice(0, 12)
        .map((issue) => `${issue.path}: ${issue.message}`)
        .join("; ")}`,
    );
  }
  const side = options.split ?? "dev";
  let selectedInputs: DecisionInput[];
  const ciSubset = options.ciSubset === true;
  if (ciSubset) {
    selectedInputs = selectCiSubset(
      options.inputs,
      splitPlan,
      options.ciSubsetSize,
      side === "test" ? "test" : "all",
    );
  } else if (side === "dev") {
    // The W50 authored corpus is the entire development set: --split dev
    // selects all development questions, never an artificial held-out slice.
    selectedInputs = [...options.inputs];
  } else if (side === "test") {
    // The disjoint split builder remains available for separate future corpora.
    selectedInputs = splitInputs(options.inputs, splitPlan, "test");
  } else {
    selectedInputs = [...options.inputs];
  }
  const labelById = indexLabelsById(options.labels);
  const selectedLabels: DecisionLabel[] = [];
  for (const input of selectedInputs) {
    const label = labelById.get(input.id);
    if (!label) throw new Error(`missing label for ${input.id}`);
    selectedLabels.push(label);
  }
  const scored: DecisionCaseScore[] = [];
  for (let index = 0; index < selectedInputs.length; index += 1) {
    const input = selectedInputs[index] as DecisionInput;
    const label = selectedLabels[index] as DecisionLabel;
    const candidate = await candidateForInput(input, options);
    scored.push(
      scoreCase(input, label, candidate),
    );
  }
  const adapterKind =
    options.adapter !== undefined
      ? "injected"
      : (options.adapterKind ?? "auto");
  const report = aggregateDecisionReport(scored, {
    split: `${side}${options.ci === true ? "+ci" : ""}${ciSubset ? "+sample" : ""}`,
    ciSubset,
    ...(options.generatedAt !== undefined ? { generatedAt: options.generatedAt } : {}),
    ...(options.thresholds !== undefined ? { thresholds: options.thresholds } : {}),
  });
  return {
    report: {
      ...report,
      adapterKind,
      splitHash: splitPlan.hash,
      splitRule: splitPlan.rule,
    },
    split: splitPlan,
    selectedInputs,
    selectedLabels,
  };
}

export interface CliOptions {
  split: "dev" | "test" | "all";
  ci: boolean;
  ciSubset: boolean;
  tasks: boolean;
  adapter: AdapterKind;
  out?: string;
  ciSubsetSize?: number;
  help: boolean;
}

export const CLI_USAGE = `Usage: bun --no-env-file run evals/decision-support/src/runner.ts [options]

Options:
  --split <dev|test|all>     Fixture split (dev = all loaded development questions; test = disjoint split for future corpora; default: dev)
  --ci                       Deterministic gate mode over the entire requested split
  --ci-subset                Use the fixed fast CI subset of the requested split
  --tasks                    Also invoke the W55 paired task harness wired to the real Wave 54 product
  --adapter <auto|ordinary|resolution>  Candidate adapter (default: auto)
  --ci-size <n>              CI subset maximum questions (default: 24)
  --out <path>               Write the JSON report to a file as well as stdout
  --help                     Show this help
`;

export function parseCliArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = {
    split: "dev",
    ci: false,
    ciSubset: false,
    tasks: false,
    adapter: "auto",
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--ci") {
      options.ci = true;
    } else if (arg === "--ci-subset") {
      options.ciSubset = true;
    } else if (arg === "--tasks") {
      options.tasks = true;
    } else if (arg === "--split") {
      const value = argv[index + 1];
      index += 1;
      if (value !== "dev" && value !== "test" && value !== "all") {
        throw new Error(`invalid --split value ${String(value)}; expected dev, test or all`);
      }
      options.split = value;
    } else if (arg.startsWith("--split=")) {
      const value = arg.slice("--split=".length);
      if (value !== "dev" && value !== "test" && value !== "all") {
        throw new Error(`invalid --split value ${value}; expected dev, test or all`);
      }
      options.split = value;
    } else if (arg === "--adapter") {
      const value = argv[index + 1];
      index += 1;
      if (value !== "auto" && value !== "ordinary" && value !== "resolution") {
        throw new Error(`invalid --adapter value ${String(value)}`);
      }
      options.adapter = value;
    } else if (arg === "--out") {
      const value = argv[index + 1];
      index += 1;
      if (!value) throw new Error("--out requires a path");
      options.out = value;
    } else if (arg === "--ci-size") {
      const value = Number(argv[index + 1]);
      index += 1;
      if (!Number.isInteger(value) || value <= 0) {
        throw new Error("--ci-size requires a positive integer");
      }
      options.ciSubsetSize = value;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

async function tryRunTasks(
  options: CliOptions,
): Promise<{ status: string; [key: string]: unknown }> {
  const productModulePath = join(DECISION_SUPPORT_ROOT, "src", "task-product.ts");
  if (existsSync(productModulePath)) {
    const module = (await import(pathToFileURL(productModulePath).href)) as Record<string, unknown>;
    const runner = module.runRegisteredTasks ?? module.runTasks ?? module.default;
    if (typeof runner === "function") {
      const result = await (runner as (opts: CliOptions) => Promise<unknown> | unknown)(options);
      if (isRecord(result) && isRecord(result.report)) {
        return {
          status: "ok",
          result: result.report,
          ...(result.productBinding !== undefined
            ? { productBinding: result.productBinding }
            : {}),
          ...(result.gates !== undefined ? { gates: result.gates } : {}),
        };
      }
      return { status: "ok", result };
    }
  }
  const candidates = [
    join(DECISION_SUPPORT_ROOT, "task", "index.ts"),
    join(DECISION_SUPPORT_ROOT, "task", "runner.ts"),
    join(DECISION_SUPPORT_ROOT, "tasks", "index.ts"),
    join(DECISION_SUPPORT_ROOT, "tasks.ts"),
  ];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const module = (await import(pathToFileURL(candidate).href)) as Record<string, unknown>;
    const runner = module.runTasks ?? module.default;
    if (typeof runner === "function") {
      const result = await (runner as (opts: CliOptions) => Promise<unknown> | unknown)(options);
      return { status: "ok", result };
    }
    return { status: "loaded", exports: Object.keys(module) };
  }
  return { status: "unavailable", reason: "task module not connected" };
}

function tasksGatePass(tasksEntry: Record<string, unknown>): boolean {
  if (tasksEntry.status !== "ok") return false;
  const gates = tasksEntry.gates;
  if (isRecord(gates) && gates.pass === false) return false;
  return true;
}

export interface CliDependencies {
  loadCorpus?: () => Promise<LoadedFixtureCorpus>;
  adapter?: CandidateAdapter;
  ordinaryRecall?: (input: DecisionInput) => OrdinaryRecallFn | Promise<OrdinaryRecallFn>;
  tasksRunner?: (options: CliOptions) => Promise<unknown> | unknown;
}

export interface CliResult {
  exitCode: number;
  payload: unknown;
}

export async function runCli(
  argv: readonly string[],
  dependencies: CliDependencies = {},
): Promise<CliResult> {
  let options: CliOptions;
  try {
    options = parseCliArgs(argv);
  } catch (error) {
    return {
      exitCode: 2,
      payload: {
        schema: DECISION_SUPPORT_REPORT_SCHEMA,
        status: "error",
        error: error instanceof Error ? error.message : String(error),
      },
    };
  }
  if (options.help) {
    return { exitCode: 0, payload: { usage: CLI_USAGE } };
  }
  let corpus: LoadedFixtureCorpus;
  try {
    corpus = await (dependencies.loadCorpus ?? loadDefaultFixtureCorpus)();
  } catch (error) {
    return {
      exitCode: 2,
      payload: {
        schema: DECISION_SUPPORT_REPORT_SCHEMA,
        status: "error",
        error: error instanceof Error ? error.message : String(error),
      },
    };
  }
  if (corpus.issues.length > 0) {
    return {
      exitCode: 2,
      payload: {
        schema: DECISION_SUPPORT_REPORT_SCHEMA,
        status: "error",
        issues: corpus.issues,
      },
    };
  }
  let result: DecisionSupportRunResult;
  try {
    result = await runDecisionSupportEvaluation({
      inputs: corpus.inputs,
      labels: corpus.labels,
      ...(dependencies.adapter !== undefined ? { adapter: dependencies.adapter } : {}),
      ...(dependencies.ordinaryRecall !== undefined
        ? { ordinaryRecall: dependencies.ordinaryRecall }
        : {}),
      adapterKind: options.adapter,
      split: options.split,
      ci: options.ci,
      ciSubset: options.ciSubset,
      ...(options.ciSubsetSize !== undefined
        ? { ciSubsetSize: options.ciSubsetSize }
        : {}),
    });
  } catch (error) {
    return {
      exitCode: 2,
      payload: {
        schema: DECISION_SUPPORT_REPORT_SCHEMA,
        status: "error",
        error: error instanceof Error ? error.message : String(error),
      },
    };
  }
  let payload: Record<string, unknown> = { ...result.report };
  let tasksOk = true;
  if (options.tasks) {
    try {
      const tasksEntry =
        dependencies.tasksRunner !== undefined
          ? { status: "ok", result: await dependencies.tasksRunner(options) }
          : await tryRunTasks(options);
      tasksOk = tasksGatePass(tasksEntry);
      payload = {
        ...payload,
        tasks: tasksEntry,
      };
    } catch (error) {
      tasksOk = false;
      payload = {
        ...payload,
        tasks: {
          status: "error",
          error: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }
  if (options.out !== undefined) {
    const outPath = resolve(process.cwd(), options.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  }
  const ciPass = result.report.gates.pass && (!options.tasks || tasksOk);
  return {
    exitCode: options.tasks && options.ci ? (ciPass ? 0 : 1) : result.report.gates.pass ? 0 : 1,
    payload,
  };
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const result = await runCli(argv);
  process.stdout.write(`${JSON.stringify(result.payload, null, 2)}\n`);
  return result.exitCode;
}

if (import.meta.main) {
  const code = await main();
  process.exit(code);
}
