import { mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";

import type { Receipt, ReceiptKey } from "../src/p89-receipts.ts";
import { removeTemp, tempDir, writeFixtureFile } from "./p89-test-utils.ts";

export type PairRow = {
  world: string;
  cluster: string;
  stratum: string;
  trial: number;
  base: boolean;
  candidate: boolean;
};

export type Pattern = readonly [boolean, boolean, boolean];

export const FAIL: Pattern = [false, false, false];
export const PASS: Pattern = [true, true, true];
export const MIXED: Pattern = [true, true, false];

export function worldRows(
  world: string,
  cluster: string,
  stratum: string,
  base: Pattern,
  candidate: Pattern,
): PairRow[] {
  return [1, 2, 3].map((trial) => ({
    world,
    cluster,
    stratum,
    trial,
    base: base[trial - 1] ?? false,
    candidate: candidate[trial - 1] ?? false,
  }));
}

export const BUILD_CONTROL = "a1".repeat(32);
export const BUILD_TREATMENT = "b2".repeat(32);
export const ARTIFACT_CONTROL = "c3".repeat(32);
export const ARTIFACT_TREATMENT = "d4".repeat(32);

export const BASE_KEY: ReceiptKey = {
  track: "memory",
  world: "dispatch",
  cluster: "cluster-a",
  variant: "control",
  budget: 1000,
  trial: 1,
  revision: "r1",
  stage: "development",
  build: BUILD_CONTROL,
  artifactDigest: ARTIFACT_CONTROL,
};

export function makeKey(overrides: Partial<ReceiptKey> = {}): ReceiptKey {
  return { ...BASE_KEY, ...overrides };
}

export function makeReceipt(
  key: ReceiptKey,
  overrides: Partial<Receipt> = {},
): Receipt {
  return {
    ...key,
    status: "pass",
    latencyMs: 12.5,
    tokens: 100,
    calls: 2,
    costUsd: 0.01,
    ...overrides,
  };
}

export const WORKSPACE_ENTRIES = [
  "node_modules/@scope/alpha/src/index.ts",
  "node_modules/beta/dist/index.js",
  "packages/alpha/src/index.ts",
] as const;

export interface ReferenceFixture {
  baseDir: string;
  root: string;
  realRoot: string;
  aliasRoot: string;
  outsideFile: string;
  outsideDirFile: string;
}

export function makeReferenceFixture(): ReferenceFixture {
  const baseDir = tempDir("cortex-p89-ref-");
  const root = join(baseDir, "root");
  writeFixtureFile(root, "packages/alpha/src/index.ts", "export const alpha = 1;\n");
  writeFixtureFile(root, "packages/beta/dist/index.js", "export const beta = 1;\n");
  writeFixtureFile(root, "packages/widget/dist/index.js", "export const widget = 1;\n");
  mkdirSync(join(root, "node_modules", "@scope"), { recursive: true });
  symlinkSync("../../packages/alpha", join(root, "node_modules", "@scope", "alpha"), "dir");
  symlinkSync("../packages/beta", join(root, "node_modules", "beta"), "dir");

  const outsideFile = join(baseDir, "outside.js");
  writeFixtureFile(baseDir, "outside.js", "export const outside = 1;\n");
  const outsideDir = join(baseDir, "outside-pkg");
  const outsideDirFile = join(outsideDir, "index.js");
  writeFixtureFile(outsideDir, "index.js", "export const outsidePkg = 1;\n");
  const siblingDir = join(baseDir, "root-escape");
  writeFixtureFile(siblingDir, "index.js", "export const sibling = 1;\n");

  symlinkSync(outsideFile, join(root, "link-out.js"), "file");
  symlinkSync(outsideDir, join(root, "node_modules", "@scope", "outside"), "dir");
  symlinkSync(join(siblingDir, "index.js"), join(root, "link-sibling-prefix.js"), "file");
  symlinkSync(join(baseDir, "does-not-exist.js"), join(root, "link-dangling.js"), "file");
  const aliasRoot = join(baseDir, "root-alias");
  symlinkSync(root, aliasRoot, "dir");
  return {
    baseDir,
    root,
    realRoot: realpathSync(root),
    aliasRoot,
    outsideFile,
    outsideDirFile,
  };
}

export function cleanupReferenceFixture(fixture: ReferenceFixture | undefined): void {
  removeTemp(fixture?.baseDir);
}
