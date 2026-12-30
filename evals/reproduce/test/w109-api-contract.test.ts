import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canonicalizeDeclarationTree,
  compareRuntimeExportKeys,
  diffDeclarationTrees,
} from "../src/p109-api-contract.ts";

function withTrees(parent: Record<string, string>, candidate: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "w109-api-contract-"));
  const parentDir = join(root, "parent");
  const candidateDir = join(root, "candidate");
  for (const [dir, files] of [
    [parentDir, parent],
    [candidateDir, candidate],
  ] as const) {
    mkdirSync(dir, { recursive: true });
    for (const [name, body] of Object.entries(files)) {
      writeFileSync(join(dir, name), body, "utf8");
    }
  }
  try {
    return diffDeclarationTrees(parentDir, candidateDir);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("w109 lane 1 API contract verifier", () => {
  test("identical declarations pass and CRLF/trailing blank lines canonicalize", () => {
    expect(canonicalizeDeclarationTree("export type A = 1;\r\n\r\n")).toBe(
      "export type A = 1;\n",
    );
    const diff = withTrees(
      { "index.d.ts": "export declare const A = 1;\r\n" },
      { "index.d.ts": "export declare const A = 1;\n\n" },
    );
    expect(diff.empty).toBe(true);
    expect(diff.entries).toEqual([]);
  });

  test("added, removed and changed declaration files fail", () => {
    const base = { "index.d.ts": "export declare const A = 1;\n" };
    const added = withTrees(base, {
      ...base,
      "extra.d.ts": "export declare const B = 2;\n",
    });
    expect(added.empty).toBe(false);
    expect(JSON.stringify(added)).toContain("extra.d.ts");
    const removed = withTrees(
      { ...base, "gone.d.ts": "export declare const C = 3;\n" },
      base,
    );
    expect(removed.empty).toBe(false);
    expect(JSON.stringify(removed)).toContain("gone.d.ts");
    const changed = withTrees(base, {
      "index.d.ts": "export declare const A = 2;\n",
    });
    expect(changed.empty).toBe(false);
    expect(changed.changed).toHaveLength(1);
  });

  test("runtime export key comparison detects added and removed keys", () => {
    expect(compareRuntimeExportKeys(["A", "B"], ["B", "A"]).match).toBe(true);
    const delta = compareRuntimeExportKeys(["A", "B"], ["B", "C"]);
    expect(delta.match).toBe(false);
    expect(delta.added).toEqual(["C"]);
    expect(delta.removed).toEqual(["A"]);
  });
});
