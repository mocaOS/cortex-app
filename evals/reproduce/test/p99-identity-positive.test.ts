// Independent positive consumer test for p99 installed artifact identity.
// Materializes a disposable consumer with known node_modules packages, then
// verifies identity resolution and loading through the consumer boundary.
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";

import { verifyInstalledArtifacts } from "../src/p99-identity.ts";

interface InstalledEntry {
  name: string;
  path: string;
  sha256: string;
}

interface InstalledIdentity {
  name: string;
  marker: string;
  entry: string;
}

interface ConsumerFixture {
  baseDir: string;
  root: string;
  realRoot: string;
  entries: InstalledEntry[];
  expectedPaths: string[];
  expectedIdentities: InstalledIdentity[];
}

const SHA256_HEX = /^[0-9a-f]{64}$/u;
const fixtures: ConsumerFixture[] = [];

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function inside(root: string, target: string): boolean {
  if (target === root) return true;
  const rel = relative(root, target);
  return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function writeFixtureFile(root: string, relativePath: string, contents: string): void {
  const fullPath = join(root, relativePath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, contents, "utf8");
}

function writePackage(
  root: string,
  storedDir: string,
  name: string,
  marker: string,
  entry: string,
): void {
  writeFixtureFile(
    root,
    `${storedDir}/package.json`,
    `${JSON.stringify(
      {
        name,
        version: "0.0.0-consumer-fixture",
        type: "module",
        main: `./${entry}`,
        exports: { ".": `./${entry}` },
      },
      null,
      2,
    )}\n`,
  );
  writeFixtureFile(
    root,
    `${storedDir}/${entry}`,
    [
      `export const identity = Object.freeze(${JSON.stringify({ name, marker, entry })});`,
      "export default identity;",
      "",
    ].join("\n"),
  );
}

function makeConsumerFixture(tag: string): ConsumerFixture {
  const baseDir = mkdtempSync(join(tmpdir(), `p99-identity-positive-${tag}-`));
  try {
    const root = join(baseDir, "consumer");
    mkdirSync(root, { recursive: true });
    const specs = [
      {
        name: "@mocaos/cortex-core",
        lexical: "node_modules/@mocaos/cortex-core",
        stored: "node_modules/@mocaos/cortex-core",
        entry: "dist/index.mjs",
        marker: `${tag}:core`,
        linked: false,
      },
      {
        name: "@mocaos/cortex-client",
        lexical: "node_modules/@mocaos/cortex-client",
        stored: "node_modules/@mocaos/cortex-client",
        entry: "dist/index.mjs",
        marker: `${tag}:client`,
        linked: false,
      },
      {
        name: "@mocaos/cortex-cli",
        lexical: "node_modules/@mocaos/cortex-cli",
        stored: "store/cortex-cli",
        entry: "dist/index.mjs",
        marker: `${tag}:cli`,
        linked: true,
      },
    ] as const;

    for (const spec of specs) {
      writePackage(root, spec.stored, spec.name, spec.marker, spec.entry);
    }
    for (const spec of specs) {
      if (!spec.linked) continue;
      const linkPath = join(root, spec.lexical);
      const target = relative(dirname(linkPath), join(root, spec.stored));
      symlinkSync(target, linkPath, "dir");
    }

    const entries: InstalledEntry[] = [];
    const expectedPaths: string[] = [];
    const expectedIdentities: InstalledIdentity[] = [];
    for (const spec of specs) {
      const relativePath = `${spec.lexical}/${spec.entry}`;
      const lexicalFile = join(root, relativePath);
      entries.push({
        name: spec.name,
        path: relativePath,
        sha256: sha256File(lexicalFile),
      });
      expectedPaths.push(realpathSync(lexicalFile));
      expectedIdentities.push({ name: spec.name, marker: spec.marker, entry: spec.entry });
    }

    const imports = specs.map(
      (spec, index) => `import package${index} from ${JSON.stringify(spec.name)};`,
    );
    writeFixtureFile(
      root,
      "consumer.mjs",
      [
        ...imports,
        `export const loaded = [${specs.map((_, index) => `package${index}`).join(", ")}];`,
        "",
      ].join("\n"),
    );

    return {
      baseDir,
      root,
      realRoot: realpathSync(root),
      entries,
      expectedPaths,
      expectedIdentities,
    };
  } catch (error) {
    rmSync(baseDir, { recursive: true, force: true });
    throw error;
  }
}

function newFixture(tag: string): ConsumerFixture {
  const fixture = makeConsumerFixture(tag);
  fixtures.push(fixture);
  return fixture;
}

afterAll(() => {
  for (const fixture of fixtures) {
    rmSync(fixture.baseDir, { recursive: true, force: true });
  }
});

type ConsumerModule = { loaded: InstalledIdentity[] };
type DirectModule = { identity: InstalledIdentity; default: InstalledIdentity };

async function loadConsumer(fixture: ConsumerFixture): Promise<InstalledIdentity[]> {
  const module = (await import(
    pathToFileURL(join(fixture.realRoot, "consumer.mjs")).href
  )) as ConsumerModule;
  return module.loaded;
}

describe("p99 installed artifact identity positive consumer", () => {
  test("resolves, verifies and loads every installed package from a disposable consumer", async () => {
    const fixture = newFixture("primary");
    expect(fixture.entries.map((entry) => entry.name)).toEqual([
      "@mocaos/cortex-core",
      "@mocaos/cortex-client",
      "@mocaos/cortex-cli",
    ]);
    for (const entry of fixture.entries) expect(entry.sha256).toMatch(SHA256_HEX);

    const resolved = verifyInstalledArtifacts(fixture.root, fixture.entries);
    expect(resolved).toEqual(fixture.expectedPaths);
    expect(resolved).toHaveLength(fixture.entries.length);
    for (const [index, resolvedPath] of resolved.entries()) {
      const entry = fixture.entries[index];
      if (entry === undefined) throw new Error(`entry ${index} missing`);
      expect(isAbsolute(resolvedPath)).toBe(true);
      expect(inside(fixture.realRoot, resolvedPath)).toBe(true);
      expect(resolvedPath).toBe(realpathSync(join(fixture.realRoot, entry.path)));
      expect(sha256File(resolvedPath)).toBe(entry.sha256);
    }

    const linked = resolved[2];
    if (linked === undefined) throw new Error("linked package path missing");
    expect(linked).toBe(join(fixture.realRoot, "store", "cortex-cli", "dist", "index.mjs"));
    expect(linked).not.toBe(join(fixture.realRoot, fixture.entries[2]!.path));
    expect(linked).not.toContain(`node_modules${sep}@mocaos${sep}cortex-cli`);

    expect(verifyInstalledArtifacts(fixture.root, fixture.entries)).toEqual(resolved);

    const reversedEntries = [...fixture.entries].reverse();
    const reversedResolved = verifyInstalledArtifacts(fixture.root, reversedEntries);
    expect(reversedResolved).toEqual([...resolved].reverse());

    const loaded = await loadConsumer(fixture);
    expect(loaded).toEqual(fixture.expectedIdentities);
    for (const [index, loadedPackage] of loaded.entries()) {
      const expectedIdentity = fixture.expectedIdentities[index];
      if (expectedIdentity === undefined) throw new Error(`expected identity ${index} missing`);
      expect(loadedPackage.marker).toBe(expectedIdentity.marker);
      const resolvedPath = resolved[index];
      if (resolvedPath === undefined) throw new Error(`resolved path ${index} missing`);
      const direct = (await import(pathToFileURL(resolvedPath).href)) as DirectModule;
      expect(direct.identity).toEqual(loadedPackage);
      expect(direct.default).toEqual(loadedPackage);
    }
  });

  test("keeps same-named installed packages isolated across two disposable consumers", async () => {
    const left = newFixture("left");
    const right = newFixture("right");
    expect(left.entries.map((entry) => entry.name)).toEqual(
      right.entries.map((entry) => entry.name),
    );
    for (const [index, leftEntry] of left.entries.entries()) {
      const rightEntry = right.entries[index];
      if (rightEntry === undefined) throw new Error(`right entry ${index} missing`);
      expect(leftEntry.sha256).not.toBe(rightEntry.sha256);
    }

    const leftResolved = verifyInstalledArtifacts(left.root, left.entries);
    const rightResolved = verifyInstalledArtifacts(right.root, right.entries);
    expect(leftResolved).toEqual(left.expectedPaths);
    expect(rightResolved).toEqual(right.expectedPaths);
    for (const leftPath of leftResolved) {
      expect(inside(left.realRoot, leftPath)).toBe(true);
      expect(inside(right.realRoot, leftPath)).toBe(false);
    }
    for (const rightPath of rightResolved) {
      expect(inside(right.realRoot, rightPath)).toBe(true);
      expect(inside(left.realRoot, rightPath)).toBe(false);
    }
    expect(leftResolved[0]).not.toBe(rightResolved[0]);

    const leftLoaded = await loadConsumer(left);
    const rightLoaded = await loadConsumer(right);
    expect(leftLoaded).toEqual(left.expectedIdentities);
    expect(rightLoaded).toEqual(right.expectedIdentities);
    for (const [index, leftPackage] of leftLoaded.entries()) {
      const rightPackage = rightLoaded[index];
      if (rightPackage === undefined) throw new Error(`right package ${index} missing`);
      expect(leftPackage.name).toBe(rightPackage.name);
      expect(leftPackage.marker).not.toBe(rightPackage.marker);
    }
  });
});
