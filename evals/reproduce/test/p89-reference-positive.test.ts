import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { isAbsolute, join, relative } from "node:path";

import { resolveReference } from "../src/p89-reference.ts";
import {
  WORKSPACE_ENTRIES,
  cleanupReferenceFixture,
  makeReferenceFixture,
} from "./p89-fixtures.ts";
import type { ReferenceFixture } from "./p89-fixtures.ts";

let fixture: ReferenceFixture | undefined;
beforeAll(() => {
  fixture = makeReferenceFixture();
});
afterAll(() => {
  cleanupReferenceFixture(fixture);
});

const current = (): ReferenceFixture => {
  if (fixture === undefined) throw new Error("reference fixture missing");
  return fixture;
};

const inside = (root: string, target: string): boolean => {
  const rel = relative(root, target);
  return rel.length > 0 && rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel);
};

const expectedWorkspace = (f: ReferenceFixture): string[] => [
  join(f.realRoot, "packages", "alpha", "src", "index.ts"),
  join(f.realRoot, "packages", "beta", "dist", "index.js"),
  join(f.realRoot, "packages", "alpha", "src", "index.ts"),
];

describe("p89 snapshot reference resolution positive control", () => {
  test("resolves workspace-linked TS and JS entries to canonical real paths in order", () => {
    const f = current();
    const resolved = resolveReference(f.root, [...WORKSPACE_ENTRIES]);
    expect(resolved).toEqual(expectedWorkspace(f));
    expect(resolved).toHaveLength(WORKSPACE_ENTRIES.length);
    expect(resolved[0]).toBe(resolved[2]);
    for (const path of resolved) {
      expect(isAbsolute(path)).toBe(true);
      expect(inside(f.realRoot, path)).toBe(true);
    }
    expect(resolved[0]).not.toContain(`${join("node_modules", "@scope", "alpha")}/src/index.ts`);
    expect(resolved[1]).not.toContain(`${join("node_modules", "beta")}/dist/index.js`);
  });

  test("resolves two independent snapshots strictly from their own roots", () => {
    const left = current();
    const right = makeReferenceFixture();
    try {
      const leftResolved = resolveReference(left.root, [...WORKSPACE_ENTRIES]);
      const rightResolved = resolveReference(right.root, [...WORKSPACE_ENTRIES]);
      expect(leftResolved).toEqual(expectedWorkspace(left));
      expect(rightResolved).toEqual(expectedWorkspace(right));
      for (const path of leftResolved) {
        expect(inside(left.realRoot, path)).toBe(true);
        expect(inside(right.realRoot, path)).toBe(false);
      }
      for (const path of rightResolved) {
        expect(inside(right.realRoot, path)).toBe(true);
        expect(inside(left.realRoot, path)).toBe(false);
      }
      expect(leftResolved[0]).not.toBe(rightResolved[0]);
    } finally {
      cleanupReferenceFixture(right);
    }
  });

  test("accepts a root addressed through a symlink using its real root boundary", () => {
    const f = current();
    const entries = [
      "node_modules/@scope/alpha/src/index.ts",
      "packages/beta/dist/index.js",
    ];
    const resolved = resolveReference(f.aliasRoot, entries);
    expect(resolved).toEqual([
      join(f.realRoot, "packages", "alpha", "src", "index.ts"),
      join(f.realRoot, "packages", "beta", "dist", "index.js"),
    ]);
    for (const path of resolved) expect(inside(f.realRoot, path)).toBe(true);
  });
});
