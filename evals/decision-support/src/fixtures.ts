import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { DecisionInput, DecisionLabel } from "./types.ts";
import {
  fixtureSourceLeaksLabels,
  validateCorpus,
  type ValidationIssue,
} from "./validation.ts";

export interface FixtureSet {
  name: string;
  inputs: DecisionInput[];
  labels: DecisionLabel[];
  inputSource?: string;
  labelSource?: string;
  inputLabelFree?: boolean;
}

export interface LoadedFixtureCorpus {
  inputs: DecisionInput[];
  labels: DecisionLabel[];
  sets: FixtureSet[];
  issues: ValidationIssue[];
  searched: string[];
}

const HERE = dirname(fileURLToPath(import.meta.url));
export const DECISION_SUPPORT_ROOT = resolve(HERE, "..");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertPlainJson(value: unknown, path: string, seen = new Set<unknown>()): void {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    if (typeof value === "number" && !Number.isFinite(value)) {
      throw new Error(`${path} must be a finite JSON number`);
    }
    return;
  }
  if (typeof value !== "object") {
    throw new Error(`${path} is not plain JSON-serializable`);
  }
  if (seen.has(value)) throw new Error(`${path} contains a cycle`);
  seen.add(value);
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertPlainJson(entry, `${path}[${index}]`, seen));
  } else {
    if (Object.getPrototypeOf(value) !== Object.prototype) {
      throw new Error(`${path} must be a plain object`);
    }
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry !== undefined) assertPlainJson(entry, `${path}.${key}`, seen);
    }
  }
  seen.delete(value);
}

export function buildFixtureSet(
  name: string,
  inputs: unknown,
  labels: unknown,
  sources: { inputSource?: string; labelSource?: string } = {},
): FixtureSet {
  if (!Array.isArray(inputs)) {
    throw new Error(`${name}: inputs.ts must export inputs as an array`);
  }
  if (!Array.isArray(labels)) {
    throw new Error(`${name}: labels.ts must export labels as an array`);
  }
  assertPlainJson(inputs, `${name}.inputs`);
  assertPlainJson(labels, `${name}.labels`);
  const inputLabelFree =
    sources.inputSource !== undefined
      ? !fixtureSourceLeaksLabels(sources.inputSource)
      : undefined;
  if (inputLabelFree === false) {
    throw new Error(`${name}: inputs.ts accesses labels`);
  }
  if (sources.inputSource !== undefined && sources.labelSource !== undefined) {
    // Labels stay on the scoring side; nothing is merged into the inputs here.
  }
  return {
    name,
    inputs: inputs as DecisionInput[],
    labels: labels as DecisionLabel[],
    ...(sources.inputSource !== undefined ? { inputSource: sources.inputSource } : {}),
    ...(sources.labelSource !== undefined ? { labelSource: sources.labelSource } : {}),
    ...(inputLabelFree !== undefined ? { inputLabelFree } : {}),
  };
}

export function resolveFixtureSetDir(
  name: "pairs" | "edges",
  root = DECISION_SUPPORT_ROOT,
): { dir?: string; searched: string[] } {
  const candidates = [
    join(root, "fixtures", name),
    join(root, name),
  ];
  for (const candidate of candidates) {
    if (
      existsSync(join(candidate, "inputs.ts")) &&
      existsSync(join(candidate, "labels.ts"))
    ) {
      return { dir: candidate, searched: candidates };
    }
  }
  return { searched: candidates };
}

export async function loadFixtureSetFromDir(
  name: "pairs" | "edges",
  dir: string,
): Promise<FixtureSet> {
  const inputsPath = join(dir, "inputs.ts");
  const labelsPath = join(dir, "labels.ts");
  const [inputsModule, labelsModule] = await Promise.all([
    import(pathToFileURL(inputsPath).href) as Promise<Record<string, unknown>>,
    import(pathToFileURL(labelsPath).href) as Promise<Record<string, unknown>>,
  ]);
  if (!("inputs" in inputsModule)) {
    throw new Error(`${inputsPath} must export \`inputs\``);
  }
  if (!("labels" in labelsModule)) {
    throw new Error(`${labelsPath} must export \`labels\``);
  }
  const set = buildFixtureSet(name, inputsModule.inputs, labelsModule.labels, {
    inputSource: readFileSync(inputsPath, "utf8"),
    labelSource: readFileSync(labelsPath, "utf8"),
  });
  return set;
}

/**
 * Load the two fixture sets owned by p50-pairs and p50-edges. Input code and
 * label code are imported from separate modules; labels are never merged into
 * inputs.
 */
export async function loadDefaultFixtureCorpus(
  root = DECISION_SUPPORT_ROOT,
): Promise<LoadedFixtureCorpus> {
  const sets: FixtureSet[] = [];
  const searched: string[] = [];
  for (const name of ["pairs", "edges"] as const) {
    const resolved = resolveFixtureSetDir(name, root);
    searched.push(...resolved.searched);
    if (resolved.dir) sets.push(await loadFixtureSetFromDir(name, resolved.dir));
  }
  if (sets.length === 0) {
    throw new Error(
      `no decision-support fixture set found; searched ${searched.join(", ")}`,
    );
  }
  const inputs = sets.flatMap((set) => set.inputs);
  const labels = sets.flatMap((set) => set.labels);
  const issues = validateCorpus(inputs, labels, { requireFixtureCoordinates: true });
  if (sets.length < 2) {
    const found = new Set(sets.map((set) => set.name));
    for (const name of ["pairs", "edges"]) {
      if (!found.has(name)) {
        issues.push({
          path: `fixtures.${name}`,
          message: `missing ${name} fixture set; searched ${searched.join(", ")}`,
        });
      }
    }
  }
  return { inputs, labels, sets, issues, searched };
}

export function fixtureModulesFromSet(set: FixtureSet): {
  inputsModule: { inputs: DecisionInput[] };
  labelsModule: { labels: DecisionLabel[] };
} {
  return {
    inputsModule: { inputs: set.inputs },
    labelsModule: { labels: set.labels },
  };
}

export function findLabel(
  labels: readonly DecisionLabel[],
  inputId: string,
): DecisionLabel | undefined {
  return labels.find((label) => label.id === inputId);
}

export function indexLabelsById(
  labels: readonly DecisionLabel[],
): Map<string, DecisionLabel> {
  const map = new Map<string, DecisionLabel>();
  for (const label of labels) map.set(label.id, label);
  return map;
}

export { isRecord };
