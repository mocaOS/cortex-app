import {
  DECISION_SUPPORT_SPLIT_SCHEMA,
  type DecisionInput,
  type DecisionLabel,
} from "./types.ts";
import { normalizeText, validateCorpus, type ValidationIssue } from "./validation.ts";
import { canonicalJson, sha256Hex } from "./util.ts";

export const SPLIT_RULE_V1 =
  "group components by organization+family+template+document; pair intact; sha256 order; dev target 40%";
export const DEFAULT_CI_SUBSET_SIZE = 24;
const SPLIT_SALT = "cortex/decision-support-split@1";

export interface DecisionSplitGroup {
  id: string;
  keys: string[];
  unitIds: string[];
  inputIds: string[];
  split: "dev" | "test";
  hash: string;
}

export interface DecisionSplit {
  schema: typeof DECISION_SUPPORT_SPLIT_SCHEMA;
  rule: string;
  hash: string;
  dev: string[];
  test: string[];
  byId: Record<string, "dev" | "test">;
  pairSplits: Record<string, "dev" | "test">;
  groups: DecisionSplitGroup[];
}

export interface BuildSplitOptions {
  devFraction?: number;
  salt?: string;
}

class UnionFind {
  private parent = new Map<string, string>();

  find(key: string): string {
    const existing = this.parent.get(key);
    if (existing === undefined) {
      this.parent.set(key, key);
      return key;
    }
    if (existing === key) return key;
    const root = this.find(existing);
    this.parent.set(key, root);
    return root;
  }

  union(a: string, b: string): void {
    const rootA = this.find(a);
    const rootB = this.find(b);
    if (rootA === rootB) return;
    if (rootA < rootB) this.parent.set(rootB, rootA);
    else this.parent.set(rootA, rootB);
  }
}

function unitKeyFor(input: DecisionInput): string {
  return input.pairId !== undefined ? `pair:${input.pairId}` : `edge:${input.id}`;
}

function leakageKeysFor(input: DecisionInput): string[] {
  const keys = [
    `organization:${normalizeText(input.organization)}`,
    `family:${normalizeText(input.family)}`,
    `template:${normalizeText(input.template)}`,
  ];
  for (const doc of input.documents) {
    keys.push(`document:${doc.id}`);
  }
  return keys;
}

/**
 * Deterministic, label-free split builder. Inputs sharing an organization,
 * subject family, template or document stay on one side; both members of a
 * pair always stay together.
 */
export function buildSplit(
  inputs: readonly DecisionInput[],
  labels?: readonly DecisionLabel[],
  options: BuildSplitOptions = {},
): DecisionSplit {
  if (labels !== undefined) {
    const issues = validateCorpus(inputs, labels);
    if (issues.length > 0) {
      throw new Error(
        `invalid decision-support corpus: ${issues
          .slice(0, 12)
          .map((issue) => `${issue.path}: ${issue.message}`)
          .join("; ")}`,
      );
    }
  }
  const seen = new Set<string>();
  for (const input of inputs) {
    if (seen.has(input.id)) throw new Error(`duplicate input id ${input.id}`);
    seen.add(input.id);
  }
  if (inputs.length === 0) {
    throw new Error("cannot split an empty decision-support corpus");
  }
  const devFraction = options.devFraction ?? 0.4;
  if (!(devFraction > 0 && devFraction < 1)) {
    throw new Error("devFraction must be between 0 and 1");
  }
  const salt = options.salt ?? SPLIT_SALT;
  const unionFind = new UnionFind();
  const unitKeys = new Set<string>();
  for (const input of inputs) {
    const unit = unitKeyFor(input);
    unitKeys.add(unit);
    unionFind.find(unit);
    for (const key of leakageKeysFor(input)) {
      unionFind.union(unit, key);
    }
  }
  const components = new Map<
    string,
    { unitIds: Set<string>; keys: Set<string>; inputIds: Set<string> }
  >();
  for (const unit of unitKeys) {
    const root = unionFind.find(unit);
    const component = components.get(root) ?? {
      unitIds: new Set<string>(),
      keys: new Set<string>(),
      inputIds: new Set<string>(),
    };
    component.unitIds.add(unit);
    components.set(root, component);
  }
  for (const input of inputs) {
    const root = unionFind.find(unitKeyFor(input));
    const component = components.get(root);
    if (!component) throw new Error(`missing split component for ${input.id}`);
    component.inputIds.add(input.id);
    for (const key of leakageKeysFor(input)) component.keys.add(key);
  }
  const sortedComponents = [...components.entries()]
    .map(([, component]) => {
      const unitIds = [...component.unitIds].sort();
      const inputIds = [...component.inputIds].sort();
      const keys = [...component.keys].sort();
      const hash = sha256Hex(`${salt}\n${unitIds.join("\n")}`);
      return {
        id: `group-${hash.slice(0, 12)}`,
        unitIds,
        inputIds,
        keys,
        hash,
        size: inputIds.length,
      };
    })
    .sort((a, b) =>
      a.hash === b.hash
        ? a.unitIds.join(",").localeCompare(b.unitIds.join(","))
        : a.hash.localeCompare(b.hash),
    );
  const targetDev = Math.max(1, Math.round(inputs.length * devFraction));
  const assignments = new Map<string, "dev" | "test">();
  let devCount = 0;
  for (const component of sortedComponents) {
    const assignDev =
      devCount < targetDev &&
      (devCount + component.size <= targetDev || devCount === 0);
    const split = assignDev ? "dev" : "test";
    assignments.set(component.unitIds.join("\n"), split);
    if (split === "dev") devCount += component.size;
  }
  if (sortedComponents.length > 1) {
    let hasDev = [...assignments.values()].includes("dev");
    let hasTest = [...assignments.values()].includes("test");
    if (!hasDev) {
      const smallest = sortedComponents
        .slice()
        .sort((a, b) => a.size - b.size || a.hash.localeCompare(b.hash))[0];
      if (smallest) assignments.set(smallest.unitIds.join("\n"), "dev");
    }
    if (!hasTest) {
      const smallest = sortedComponents
        .slice()
        .sort((a, b) => a.size - b.size || a.hash.localeCompare(b.hash))[0];
      if (smallest) assignments.set(smallest.unitIds.join("\n"), "test");
    }
  }
  const groups: DecisionSplitGroup[] = sortedComponents.map((component) => ({
    id: component.id,
    keys: component.keys,
    unitIds: component.unitIds,
    inputIds: component.inputIds,
    split: assignments.get(component.unitIds.join("\n")) ?? "dev",
    hash: component.hash,
  }));
  const splitById = new Map<string, "dev" | "test">();
  const pairSplits: Record<string, "dev" | "test"> = {};
  for (const group of groups) {
    for (const inputId of group.inputIds) splitById.set(inputId, group.split);
  }
  for (const input of inputs) {
    if (input.pairId !== undefined) {
      const split = splitById.get(input.id);
      if (split) pairSplits[input.pairId] = split;
    }
  }
  const dev = inputs
    .map((input) => input.id)
    .filter((id) => splitById.get(id) === "dev")
    .sort();
  const test = inputs
    .map((input) => input.id)
    .filter((id) => splitById.get(id) === "test")
    .sort();
  const byId = Object.fromEntries(
    inputs.map((input) => [input.id, splitById.get(input.id) ?? "dev"]),
  );
  const hash = sha256Hex(
    canonicalJson({
      schema: DECISION_SUPPORT_SPLIT_SCHEMA,
      rule: SPLIT_RULE_V1,
      dev,
      test,
    }),
  );
  return {
    schema: DECISION_SUPPORT_SPLIT_SCHEMA,
    rule: SPLIT_RULE_V1,
    hash,
    dev,
    test,
    byId,
    pairSplits,
    groups,
  };
}

export function validateSplit(
  split: DecisionSplit,
  inputs: readonly DecisionInput[],
  labels?: readonly DecisionLabel[],
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const push = (path: string, message: string) => issues.push({ path, message });
  const inputIds = new Set(inputs.map((input) => input.id));
  const dev = new Set(split.dev);
  const test = new Set(split.test);
  if (dev.size !== split.dev.length) push("split.dev", "duplicate dev id");
  if (test.size !== split.test.length) push("split.test", "duplicate test id");
  for (const id of dev) {
    if (test.has(id)) push("split", `id ${id} appears in both dev and test`);
    if (!inputIds.has(id)) push("split.dev", `unknown input id ${id}`);
  }
  for (const id of test) {
    if (!inputIds.has(id)) push("split.test", `unknown input id ${id}`);
  }
  for (const id of inputIds) {
    if (!dev.has(id) && !test.has(id)) push("split", `input ${id} is unassigned`);
  }
  const splitById = new Map<string, "dev" | "test">();
  for (const id of split.dev) splitById.set(id, "dev");
  for (const id of split.test) splitById.set(id, "test");
  const pairGroups = new Map<string, DecisionInput[]>();
  for (const input of inputs) {
    if (input.pairId !== undefined) {
      const group = pairGroups.get(input.pairId) ?? [];
      group.push(input);
      pairGroups.set(input.pairId, group);
    }
  }
  for (const [pairId, group] of pairGroups) {
    if (group.length !== 2) {
      push(`split.${pairId}`, `pair has ${group.length} members`);
      continue;
    }
    const sides = new Set(group.map((input) => splitById.get(input.id)));
    if (sides.size !== 1) push(`split.${pairId}`, "pair members must share a split");
  }
  const keySides = new Map<string, Set<"dev" | "test">>();
  for (const input of inputs) {
    const side = splitById.get(input.id);
    if (!side) continue;
    for (const key of leakageKeysFor(input)) {
      const sides = keySides.get(key) ?? new Set<"dev" | "test">();
      sides.add(side);
      keySides.set(key, sides);
    }
  }
  for (const [key, sides] of keySides) {
    if (sides.size > 1) push("split", `leakage key ${key} spans dev and test`);
  }
  if (labels !== undefined) {
    const labelIds = new Set(labels.map((label) => label.id));
    for (const id of inputIds) {
      if (!labelIds.has(id)) push("split.labels", `missing label for ${id}`);
    }
    for (const id of labelIds) {
      if (!inputIds.has(id)) push("split.labels", `orphan label ${id}`);
    }
  }
  return issues;
}

export function splitInputs<T extends DecisionInput>(
  inputs: readonly T[],
  split: DecisionSplit,
  side: "dev" | "test" | "all",
): T[] {
  if (side === "all") return [...inputs];
  const allowed = new Set(side === "dev" ? split.dev : split.test);
  return inputs.filter((input) => allowed.has(input.id));
}

/**
 * Fixed fast subset for ordinary CI. Units (whole pairs and edges) are chosen
 * deterministically in hash order; pairs are never split.
 */
export function selectCiSubset<T extends DecisionInput>(
  inputs: readonly T[],
  split: DecisionSplit,
  maxQuestions = DEFAULT_CI_SUBSET_SIZE,
  side: "dev" | "test" | "all" = "dev",
): T[] {
  const allowed = new Set(
    side === "dev"
      ? split.dev
      : side === "test"
        ? split.test
        : inputs.map((input) => input.id),
  );
  const devInputs = inputs.filter((input) => allowed.has(input.id));
  if (devInputs.length === 0) return [];
  const units = new Map<string, T[]>();
  for (const input of devInputs) {
    const key = unitKeyFor(input);
    const group = units.get(key) ?? [];
    group.push(input);
    units.set(key, group);
  }
  const orderedUnits = [...units.entries()]
    .map(([key, group]) => ({
      key,
      group,
      hash: sha256Hex(`${SPLIT_SALT}/ci\n${key}`),
    }))
    .sort((a, b) =>
      a.hash === b.hash ? a.key.localeCompare(b.key) : a.hash.localeCompare(b.hash),
    );
  const selected: T[] = [];
  for (const unit of orderedUnits) {
    if (
      selected.length > 0 &&
      selected.length + unit.group.length > maxQuestions
    ) {
      continue;
    }
    selected.push(...unit.group);
    if (selected.length >= maxQuestions) break;
  }
  return selected.sort((a, b) => a.id.localeCompare(b.id));
}
