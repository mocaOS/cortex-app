/**
 * Wave 110 p110-17 lane 1 independent positive control.
 *
 * Exercises the exact-tree custody verifier in evals/reproduce/src/p110-custody.ts
 * against real temporary artifact and protected-file bytes. Every declared
 * SHA-256 is independently recomputed with node:crypto, every mandatory gate
 * carries the same case-derived tree digest and exit code 0, and the resulting
 * manifest and manifestDigest are re-derived from disk rather than trusted.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  P110_CUSTODY_SCHEMA,
  P110_ERROR_CODES,
  P110_MANDATORY_GATES,
  P110_SHA256_HEX,
  buildCustodyManifest,
  sha256FileHex,
  verifyCustody,
  verifyCustodyManifest,
} from "../src/p110-custody.ts";

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

const sha256Bytes = (value: string | Uint8Array): string =>
  createHash("sha256").update(value).digest("hex");

const writeFixtureFile = (
  root: string,
  relativePath: string,
  content: string,
): string => {
  const absolute = join(root, relativePath);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content, "utf8");
  return sha256Bytes(readFileSync(absolute));
};

const canonicalize = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      sorted[key] = canonicalize(record[key]);
    }
    return sorted;
  }
  return value;
};

const canonicalJson = (value: unknown): string =>
  JSON.stringify(canonicalize(value));

const createFixture = () => {
  const root = mkdtempSync(join(tmpdir(), "cortex-p110-17-"));
  tempRoots.push(root);

  const protectedPaths = [
    "protected/index.ts",
    "protected/schema.json",
    "protected/nested/claims.md",
  ];
  const protectedFiles = protectedPaths.map((relativePath) => ({
    path: relativePath,
    sha256: writeFixtureFile(
      root,
      relativePath,
      `untouched protected bytes for ${relativePath}\n`,
    ),
  }));

  const treeDigest = sha256Bytes(
    [
      ...protectedFiles.map((entry) => `${entry.path}:${entry.sha256}`),
      "p110-17-exact-tree-fixture",
    ].join("\n"),
  );

  const mandatoryGates = [...P110_MANDATORY_GATES];
  const gates = mandatoryGates.map((gateId, index) => {
    const artifactPath = `logs/gate-${String(index).padStart(2, "0")}.log`;
    const argv = ["bun", "run", gateId];
    const artifactHash = writeFixtureFile(
      root,
      artifactPath,
      `${JSON.stringify({
        gateId,
        argv,
        exitCode: 0,
        treeDigest,
        status: "passed",
      })}\n`,
    );
    return {
      gateId,
      argv,
      exitCode: 0,
      treeDigest,
      skipped: false,
      artifacts: [{ path: artifactPath, sha256: artifactHash }],
    };
  });

  const input = {
    expectedTreeDigest: treeDigest,
    mandatoryGates,
    gates,
    protectedFiles,
    rootDir: root,
  };

  return { root, treeDigest, mandatoryGates, gates, protectedFiles, input };
};

describe("w110 p110-17 custody positive control", () => {
  test("accepts a complete exact-tree custody rollup with real hashes and zero exits", () => {
    expect(P110_CUSTODY_SCHEMA).toBe("cortex/p110-custody@1");
    expect(Array.isArray(P110_ERROR_CODES)).toBe(true);
    expect(P110_ERROR_CODES.length).toBeGreaterThan(0);
    expect(Array.isArray(P110_MANDATORY_GATES)).toBe(true);
    expect(P110_MANDATORY_GATES.length).toBeGreaterThan(0);
    expect(new Set(P110_MANDATORY_GATES).size).toBe(
      P110_MANDATORY_GATES.length,
    );
    for (const gateId of P110_MANDATORY_GATES) {
      expect(typeof gateId).toBe("string");
      expect(gateId.trim().length).toBeGreaterThan(0);
    }

    const fixture = createFixture();
    expect(P110_SHA256_HEX.test(fixture.treeDigest)).toBe(true);

    const result = verifyCustody(fixture.input);
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.treeDigest).toBe(fixture.treeDigest);
    expect(result.manifest).not.toBeNull();
    const manifest = result.manifest!;

    expect(manifest.schema).toBe(P110_CUSTODY_SCHEMA);
    expect(manifest.treeDigest).toBe(fixture.treeDigest);
    expect(P110_SHA256_HEX.test(manifest.manifestDigest)).toBe(true);
    expect(result.manifestDigest).toBe(manifest.manifestDigest);

    const sortedMandatory = [...fixture.mandatoryGates].sort();
    expect(manifest.gates.map((gate) => gate.gateId)).toEqual(sortedMandatory);

    for (const gate of manifest.gates) {
      expect(fixture.mandatoryGates).toContain(gate.gateId);
      expect(gate.exitCode).toBe(0);
      expect(gate.argv.length).toBeGreaterThan(0);
      for (const token of gate.argv) {
        expect(typeof token).toBe("string");
        expect(token.length).toBeGreaterThan(0);
      }
      expect(gate.artifacts.length).toBeGreaterThan(0);
      const sortedArtifacts = [...gate.artifacts].sort((a, b) =>
        a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
      );
      expect(gate.artifacts).toEqual(sortedArtifacts);

      const declaredGate = fixture.gates.find(
        (entry) => entry.gateId === gate.gateId,
      );
      expect(declaredGate).toBeDefined();
      expect(gate.argv).toEqual(declaredGate!.argv);
      expect(gate.artifacts).toEqual(declaredGate!.artifacts);

      for (const artifact of gate.artifacts) {
        expect(P110_SHA256_HEX.test(artifact.sha256)).toBe(true);
        const actual = sha256Bytes(readFileSync(join(fixture.root, artifact.path)));
        expect(artifact.sha256).toBe(actual);
        expect(sha256FileHex(fixture.root, artifact.path)).toBe(actual);
        const logged = JSON.parse(
          readFileSync(join(fixture.root, artifact.path), "utf8"),
        ) as { exitCode: number; treeDigest: string };
        expect(logged.exitCode).toBe(0);
        expect(logged.treeDigest).toBe(fixture.treeDigest);
      }
    }

    const sortedProtected = [...fixture.protectedFiles].sort((a, b) =>
      a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
    );
    expect(manifest.protectedFiles).toEqual(sortedProtected);
    for (const protectedFile of manifest.protectedFiles) {
      expect(P110_SHA256_HEX.test(protectedFile.sha256)).toBe(true);
      const actual = sha256Bytes(
        readFileSync(join(fixture.root, protectedFile.path)),
      );
      expect(protectedFile.sha256).toBe(actual);
      expect(sha256FileHex(fixture.root, protectedFile.path)).toBe(actual);
    }

    // Protected files remain untouched after verification.
    for (const protectedFile of fixture.protectedFiles) {
      const actual = sha256Bytes(
        readFileSync(join(fixture.root, protectedFile.path)),
      );
      expect(actual).toBe(protectedFile.sha256);
    }

    expect(sha256FileHex(fixture.root, "logs/absent.log")).toBeNull();

    const expectedManifestDigest = sha256Bytes(
      canonicalJson({
        schema: manifest.schema,
        treeDigest: manifest.treeDigest,
        gates: manifest.gates,
        protectedFiles: manifest.protectedFiles,
      }),
    );
    expect(manifest.manifestDigest).toBe(expectedManifestDigest);
  });

  test("builds a deterministic manifest and re-verifies it independent of ordering", () => {
    const fixture = createFixture();

    const built = buildCustodyManifest(fixture.input);
    expect(built.ok).toBe(true);
    expect(built.errors).toEqual([]);
    expect(built.manifest).not.toBeNull();
    expect(built.manifestDigest).toBe(built.manifest!.manifestDigest);

    const permutedInput = {
      ...fixture.input,
      mandatoryGates: [...fixture.mandatoryGates].reverse(),
      gates: [...fixture.gates].reverse().map((gate) => ({
        ...gate,
        artifacts: [...gate.artifacts].reverse(),
      })),
      protectedFiles: [...fixture.protectedFiles].reverse(),
    };

    const permuted = buildCustodyManifest(permutedInput);
    expect(permuted.ok).toBe(true);
    expect(permuted.errors).toEqual([]);
    expect(permuted.manifest).toEqual(built.manifest);
    expect(permuted.manifestDigest).toBe(built.manifestDigest);

    const rechecked = verifyCustodyManifest(built.manifest!, permutedInput);
    expect(rechecked.ok).toBe(true);
    expect(rechecked.errors).toEqual([]);
    expect(rechecked.manifestDigest).toBe(built.manifestDigest);
    expect(rechecked.manifest).toEqual(built.manifest);

    const direct = verifyCustody(permutedInput);
    expect(direct.ok).toBe(true);
    expect(direct.errors).toEqual([]);
    expect(direct.manifest).toEqual(built.manifest);
    expect(direct.manifestDigest).toBe(built.manifestDigest);
  });
});
