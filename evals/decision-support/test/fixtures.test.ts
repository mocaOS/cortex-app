import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildFixtureSet,
  loadDefaultFixtureCorpus,
  resolveFixtureSetDir,
} from "../src/fixtures.ts";
import { EXAMPLE_INPUTS, EXAMPLE_LABELS } from "./examples.ts";

const pairInputs = EXAMPLE_INPUTS.filter((input) => input.pairId === "pair-01");
const pairLabels = EXAMPLE_LABELS.filter((label) => label.id.startsWith("pair-01"));
const edgeInput = EXAMPLE_INPUTS.find((input) => input.id === "edge-01")!;
const edgeLabel = EXAMPLE_LABELS.find((label) => label.id === "edge-01")!;

function writeSet(
  root: string,
  name: "pairs" | "edges",
  inputs: unknown,
  labels: unknown,
  layout: "fixtures" | "top" = "fixtures",
): string {
  const dir =
    layout === "fixtures" ? join(root, "fixtures", name) : join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "inputs.ts"),
    `export const inputs = ${JSON.stringify(inputs)};\n`,
    "utf8",
  );
  writeFileSync(
    join(dir, "labels.ts"),
    `export const labels = ${JSON.stringify(labels)};\n`,
    "utf8",
  );
  return dir;
}

describe("fixture loader seam", () => {
  test("loads separate inputs.ts/labels.ts sets and preserves no label access", async () => {
    const root = mkdtempSync(join(tmpdir(), "decision-support-fixtures-"));
    try {
      writeSet(root, "pairs", pairInputs, pairLabels);
      writeSet(root, "edges", [edgeInput], [edgeLabel], "top");
      expect(resolveFixtureSetDir("pairs", root).dir).toBe(
        join(root, "fixtures", "pairs"),
      );
      expect(resolveFixtureSetDir("edges", root).dir).toBe(join(root, "edges"));
      const corpus = await loadDefaultFixtureCorpus(root);
      expect(corpus.issues).toEqual([]);
      expect(corpus.sets.map((set) => set.name)).toEqual(["pairs", "edges"]);
      expect(corpus.sets.every((set) => set.inputLabelFree === true)).toBe(true);
      expect(corpus.inputs).toHaveLength(3);
      expect(corpus.labels).toHaveLength(3);
      expect(corpus.inputs.every((input) => !("state" in input))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rejects label-bearing input code and non-plain modules", async () => {
    const root = mkdtempSync(join(tmpdir(), "decision-support-leak-"));
    try {
      const dir = writeSet(root, "pairs", pairInputs, pairLabels);
      writeSet(root, "edges", [edgeInput], [edgeLabel]);
      writeFileSync(
        join(dir, "inputs.ts"),
        `import { labels } from "./labels.ts";\nexport const inputs = ${JSON.stringify(pairInputs)};\nvoid labels;\n`,
        "utf8",
      );
      await expect(loadDefaultFixtureCorpus(root)).rejects.toThrow("accesses labels");
      expect(() =>
        buildFixtureSet("bad", [{ id: "edge-01", fn: () => 1 }], []),
      ).toThrow("plain JSON");
      expect(() => buildFixtureSet("bad", {}, [])).toThrow("array");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
