import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import {
  P110_CORE_DECLARATION_COUNT,
  P110_CORE_DECLARATION_DIGEST,
  P110_MANDATORY_GATES,
  computeCoreDeclarationDigest,
  detectPythonBytecodeLeaks,
  verifyCustody,
  verifySealParentChain,
  type CustodyInput,
  type CustodySealChainInput,
} from "../src/p110-custody.ts";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const sha = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");
const canonicalJson = (value: unknown): string => {
  const sort = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(sort);
    if (input !== null && typeof input === "object") {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(input as Record<string, unknown>).sort()) {
        out[key] = sort((input as Record<string, unknown>)[key]);
      }
      return out;
    }
    return input;
  };
  return JSON.stringify(sort(value));
};
const write = (root: string, rel: string, content: string): string => {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
  return sha(content);
};

function makeFixture(): {
  root: string;
  treeDigest: string;
  input: CustodyInput;
  declarationDigest: string;
} {
  const root = mkdtempSync(join(tmpdir(), "p115-17-custody-"));
  roots.push(root);
  const protectedEntries = [
    { path: "protected/index.ts", sha256: write(root, "protected/index.ts", "export const x = 1;\n") },
    { path: "protected/schema.json", sha256: write(root, "protected/schema.json", "{\"ok\":true}\n") },
  ];
  const treeDigest = sha("p115-17-tree");
  const gates = P110_MANDATORY_GATES.map((gateId, index) => {
    const artifactPath = `logs/gate-${String(index).padStart(2, "0")}.log`;
    const hash = write(root, artifactPath, `gate ${gateId} on ${treeDigest}\n`);
    return {
      gateId,
      argv: ["bun", "run", gateId],
      exitCode: 0,
      treeDigest,
      artifacts: [{ path: artifactPath, sha256: hash }],
    };
  });
  // 223 public .d.ts candidate + parent declaration fixtures.
  const declDir = join(root, "packages/core/src");
  const parentDir = join(root, "packages/core-parent/src");
  for (let i = 0; i < P110_CORE_DECLARATION_COUNT; i += 1) {
    const rel = `m${String(i).padStart(3, "0")}.d.ts`;
    const content = `export declare const v${i}: number;\n`;
    mkdirSync(declDir, { recursive: true });
    mkdirSync(parentDir, { recursive: true });
    writeFileSync(join(declDir, rel), content, "utf8");
    writeFileSync(join(parentDir, rel), content, "utf8");
  }
  const computed = computeCoreDeclarationDigest(declDir);
  expect(computed.ok).toBe(true);
  expect(computed.count).toBe(223);
  const declarationDigest = computed.digest ?? "";
  const link = (sealId: string, tree: string, parentDigest: string | null) => {
    const body = { sealId, treeDigest: tree, parentDigest };
    return { ...body, digest: sha(canonicalJson(body)) };
  };
  const ancestor = link("seal114", treeDigest, null);
  const current = link("seal115", treeDigest, ancestor.digest);
  const sealChain: CustodySealChainInput = {
    current,
    ancestors: [ancestor],
    anchorDigest: null,
  };
  const input: CustodyInput = {
    expectedTreeDigest: treeDigest,
    mandatoryGates: [...P110_MANDATORY_GATES],
    gates,
    protectedFiles: protectedEntries,
    rootDir: root,
    declarationParity: {
      declarationDir: "packages/core/src",
      parentDeclarationDir: "packages/core-parent/src",
      requireParentParity: true,
      expectedDigest: declarationDigest,
    },
    sealChain,
  };
  return { root, treeDigest, input, declarationDigest };
}

describe("p115-17 custody strict fail-closed hardening", () => {
  test("accepts complete exact-tree custody with 223/223 declarations, clean bytecode scan and contiguous seal chain", () => {
    const fixture = makeFixture();
    const result = verifyCustody(fixture.input);
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.manifest?.manifestDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(detectPythonBytecodeLeaks(fixture.root).ok).toBe(true);
    expect(verifySealParentChain(fixture.input.sealChain!).ok).toBe(true);
  });

  test("default P110_CORE_DECLARATION_DIGEST matches the intact candidate tree declaration surface", () => {
    const repoRoot = resolve(import.meta.dir, "../../..");
    const realCoreSrc = join(repoRoot, "packages/core/src");
    const computed = computeCoreDeclarationDigest(realCoreSrc);
    expect(computed.ok).toBe(true);
    expect(computed.count).toBe(P110_CORE_DECLARATION_COUNT);
    expect(computed.digest).toBe(P110_CORE_DECLARATION_DIGEST);

    const root = mkdtempSync(join(tmpdir(), "p115-17-default-digest-"));
    roots.push(root);
    cpSync(realCoreSrc, join(root, "packages/core/src"), { recursive: true });
    const protectedEntries = [
      { path: "protected/index.ts", sha256: write(root, "protected/index.ts", "export const x = 1;\n") },
    ];
    const treeDigest = sha("p115-17-default-tree");
    const gates = P110_MANDATORY_GATES.map((gateId, index) => {
      const artifactPath = `logs/gate-${String(index).padStart(2, "0")}.log`;
      const hash = write(root, artifactPath, `gate ${gateId} on ${treeDigest}\n`);
      return {
        gateId,
        argv: ["bun", "run", gateId],
        exitCode: 0,
        treeDigest,
        artifacts: [{ path: artifactPath, sha256: hash }],
      };
    });
    const input: CustodyInput = {
      expectedTreeDigest: treeDigest,
      mandatoryGates: [...P110_MANDATORY_GATES],
      gates,
      protectedFiles: protectedEntries,
      rootDir: root,
      declarationParity: { declarationDir: "packages/core/src" },
    };
    const result = verifyCustody(input);
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    const manifestRecord = result.manifest as unknown as Record<string, unknown> | null;
    const manifestParity = manifestRecord?.["declarationParity"] as Record<string, unknown> | undefined;
    expect(manifestParity?.["digest"]).toBe(P110_CORE_DECLARATION_DIGEST);
  });

  test("rejects caller-narrowed mandatoryGates", () => {
    const fixture = makeFixture();
    const narrowed: CustodyInput = {
      ...fixture.input,
      mandatoryGates: ["typecheck"],
      gates: fixture.input.gates.filter((gate) => gate.gateId === "typecheck"),
    };
    const result = verifyCustody(narrowed);
    expect(result.ok).toBe(false);
    expect(result.errors.some((entry) => entry.code === "mandatory_gates_narrowed" || entry.code === "missing_gate")).toBe(true);
  });

  test("rejects mutated artifact hash and mutated protected path", () => {
    const fixture = makeFixture();
    const mutatedGate = {
      ...fixture.input,
      gates: fixture.input.gates.map((gate, index) =>
        index === 0
          ? { ...gate, artifacts: gate.artifacts.map((art) => ({ ...art, sha256: "0".repeat(64) })) }
          : gate,
      ),
    };
    const gateResult = verifyCustody(mutatedGate);
    expect(gateResult.ok).toBe(false);
    expect(gateResult.errors.some((entry) => entry.code === "artifact_hash_mismatch")).toBe(true);

    write(fixture.root, "protected/schema.json", "{\"ok\":false}\n");
    const protectedResult = verifyCustody(fixture.input);
    expect(protectedResult.ok).toBe(false);
    expect(protectedResult.errors.some((entry) => entry.code === "protected_file_modified")).toBe(true);
  });

  test("rejects .pyc/__pycache__ bytecode leaks and declaration digest drift", () => {
    const fixture = makeFixture();
    write(fixture.root, "packages/core/src/__pycache__/cached.pyc", "pyc");
    const leakResult = verifyCustody(fixture.input);
    expect(leakResult.ok).toBe(false);
    expect(leakResult.errors.some((entry) => entry.code === "bytecode_leak")).toBe(true);

    const fixture2 = makeFixture();
    const drift: CustodyInput = {
      ...fixture2.input,
      declarationParity: { ...fixture2.input.declarationParity, expectedDigest: "f".repeat(64) },
    };
    const driftResult = verifyCustody(drift);
    expect(driftResult.ok).toBe(false);
    expect(driftResult.errors.some((entry) => entry.code === "declaration_digest_mismatch")).toBe(true);

    write(fixture2.root, "packages/core-parent/src/m000.d.ts", "export declare const drifted: number;\n");
    const parentResult = verifyCustody(fixture2.input);
    expect(parentResult.ok).toBe(false);
    expect(parentResult.errors.some((entry) => entry.code === "declaration_parent_mismatch")).toBe(true);
  });

  test("rejects broken or mismatched seal parent-chain lineage", () => {
    const fixture = makeFixture();
    const chain = fixture.input.sealChain!;
    const broken: CustodySealChainInput = {
      ...chain,
      current: { ...chain.current, parentDigest: "1".repeat(64) },
    };
    const result = verifyCustody({ ...fixture.input, sealChain: broken });
    expect(result.ok).toBe(false);
    expect(result.errors.some((entry) => /seal_/.test(entry.code))).toBe(true);
  });
});
