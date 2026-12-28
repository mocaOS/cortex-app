/**
 * P99 identity negative control: substituting a workspace path for an installed
 * consumer entry must be rejected even when the name and SHA-256 match an
 * identical installed copy. Restoring the consumer-relative path verifies the
 * same artifacts in order.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { realpathSync, symlinkSync } from "node:fs";
import { join, relative } from "node:path";

import { verifyInstalledArtifacts } from "../src/p99-identity.ts";
import { removeTemp, tempDir, writeFixtureFile } from "./p89-test-utils.ts";

type ArtifactEntry = { name: string; path: string; sha256: string };

const INDEX_FILE = "node_modules/@mocaos/cortex-core/dist/index.js";
const MANIFEST_FILE = "node_modules/@mocaos/cortex-core/package.json";
const WORKSPACE_INDEX_FILE = "packages/core/dist/index.js";
const SYMLINK_INDEX_FILE = "node_modules/@mocaos/cortex-core/dist/workspace-index.js";
const INDEX_CONTENT = 'export const identity = "p99-installed";\n';
const MANIFEST_CONTENT =
  '{"name":"@mocaos/cortex-core","version":"0.0.0-p99","type":"module"}\n';

interface IdentityFixture {
  baseDir: string;
  consumerRoot: string;
  realConsumerRoot: string;
  entries: readonly [ArtifactEntry, ArtifactEntry];
  workspaceIndex: string;
  workspacePath: string;
  symlinkPath: string;
}

function digest(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

let fixture: IdentityFixture | undefined;

beforeAll(() => {
  const baseDir = tempDir("cortex-p99-identity-neg-");
  const consumerRoot = join(baseDir, "consumer");
  const workspaceRoot = join(baseDir, "workspace");
  writeFixtureFile(consumerRoot, INDEX_FILE, INDEX_CONTENT);
  writeFixtureFile(consumerRoot, MANIFEST_FILE, MANIFEST_CONTENT);
  writeFixtureFile(workspaceRoot, WORKSPACE_INDEX_FILE, INDEX_CONTENT);
  const workspaceIndex = join(workspaceRoot, WORKSPACE_INDEX_FILE);
  const symlinkPath = join(consumerRoot, SYMLINK_INDEX_FILE);
  symlinkSync(workspaceIndex, symlinkPath, "file");
  const manifestEntry: ArtifactEntry = {
    name: "@mocaos/cortex-core/package.json",
    path: MANIFEST_FILE,
    sha256: digest(MANIFEST_CONTENT),
  };
  const indexEntry: ArtifactEntry = {
    name: "@mocaos/cortex-core/dist/index.js",
    path: INDEX_FILE,
    sha256: digest(INDEX_CONTENT),
  };
  fixture = {
    baseDir,
    consumerRoot,
    realConsumerRoot: realpathSync(consumerRoot),
    entries: [manifestEntry, indexEntry],
    workspaceIndex,
    workspacePath: relative(consumerRoot, workspaceIndex),
    symlinkPath: SYMLINK_INDEX_FILE,
  };
});

afterAll(() => {
  removeTemp(fixture?.baseDir);
});

describe("p99 installed artifact identity negative controls", () => {
  test("rejects a substituted workspace path and accepts the matched consumer control", () => {
    const f = fixture;
    if (f === undefined) throw new Error("identity fixture missing");
    const expected = [
      join(f.realConsumerRoot, MANIFEST_FILE),
      join(f.realConsumerRoot, INDEX_FILE),
    ];
    const [manifestEntry, indexEntry] = f.entries;

    // Matched control: the disposable consumer's installed closure verifies in order.
    expect(verifyInstalledArtifacts(f.consumerRoot, f.entries)).toEqual(expected);

    // Known bad: identical bytes and digest, but the entry escapes to the workspace.
    expect(() =>
      verifyInstalledArtifacts(f.consumerRoot, [
        manifestEntry,
        { ...indexEntry, path: f.workspacePath },
      ]),
    ).toThrow();
    expect(() =>
      verifyInstalledArtifacts(f.consumerRoot, [
        manifestEntry,
        { ...indexEntry, path: f.workspaceIndex },
      ]),
    ).toThrow();

    // Known bad: an in-root symlink whose real path resolves into the workspace.
    expect(() =>
      verifyInstalledArtifacts(f.consumerRoot, [
        manifestEntry,
        { ...indexEntry, path: f.symlinkPath },
      ]),
    ).toThrow();

    // Recovery control: restoring the consumer-relative path verifies again.
    expect(verifyInstalledArtifacts(f.consumerRoot, f.entries)).toEqual(expected);
  });
});
