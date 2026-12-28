import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { resolveReference } from "../src/p89-reference.ts";
import { cleanupReferenceFixture, makeReferenceFixture } from "./p89-fixtures.ts";
import type { ReferenceFixture } from "./p89-fixtures.ts";

let fixture: ReferenceFixture | undefined;
beforeAll(() => {
  fixture = makeReferenceFixture();
});
afterAll(() => {
  cleanupReferenceFixture(fixture);
});

describe("p89 reference resolver negative controls", () => {
  test("rejects empty, missing, dangling, directory, traversal, absolute and escaping entries", () => {
    const f = fixture;
    if (f === undefined) throw new Error("reference fixture missing");
    const cases: Array<[string, readonly string[]]> = [
      ["empty list", []],
      ["missing file", ["packages/alpha/src/missing.js"]],
      ["dangling symlink", ["link-dangling.js"]],
      ["directory", ["packages/widget/dist"]],
      ["package directory", ["packages/widget"]],
      ["symlinked package directory", ["node_modules/@scope/alpha"]],
      ["parent traversal", ["../outside.js"]],
      ["nested traversal", ["packages/../../outside.js"]],
      ["traversal to outside package", ["../outside-pkg/index.js"]],
      ["absolute file inside root", [join(f.realRoot, "packages", "alpha", "src", "index.ts")]],
      ["absolute outside file", [f.outsideFile]],
      ["escaping file symlink", ["link-out.js"]],
      ["escaping directory symlink", ["node_modules/@scope/outside/index.js"]],
      ["sibling-prefix symlink", ["link-sibling-prefix.js"]],
    ];
    for (const [name, entries] of cases) {
      expect(() => resolveReference(f.root, entries), name).toThrow();
    }
    expect(existsSync(f.outsideFile)).toBe(true);
    expect(existsSync(f.outsideDirFile)).toBe(true);
    expect(resolveReference(f.root, ["packages/alpha/src/index.ts"])).toEqual([
      join(f.realRoot, "packages", "alpha", "src", "index.ts"),
    ]);
  });
});
