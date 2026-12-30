/**
 * Wave 110 p110-19 (Lane 3, positive) — Identical verdicts and canonical bytes
 * across installed Bun and Python runtimes plus explicit Rust boundary.
 *
 * Builds a real offline tarball consumer for @mocaos/cortex-core and
 * @mocaos/cortex-client and an isolated mocaos-cortex 2.3.6 wheel outside the
 * repository, then drives evals/reproduce/src/p110-language.ts over all 84
 * frozen evals/conformance/fixtures/p99-wire.json vectors.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  P110_LANGUAGE_SCHEMA,
  P110_RUNTIMES,
  P110_RUST_STATUS,
  P110_WIRE_CORPUS_PATH,
  P110_WIRE_CORPUS_SHA256,
  P110_WIRE_FAMILY_COUNTS,
  P110_WIRE_TOTAL,
  canonicalObservationBytes,
  runP110LanguageVerification,
  rustUncompiledMarker,
  validateInstalledProvenance,
  type LanguageVerificationReceipt,
  type RuntimeMatrixOutput,
  type RuntimeVectorResult,
  type WireObservation,
} from "../src/p110-language.ts";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const CORPUS_PATH = join(REPO_ROOT, P110_WIRE_CORPUS_PATH);
const CORPUS_TEXT = readFileSync(CORPUS_PATH, "utf8");

interface CorpusCase {
  id: string;
  family: string;
  wire: string;
  expected: { ok: boolean; code?: string; rendered?: string };
}
interface CorpusDocument {
  schema: string;
  cases: CorpusCase[];
}

const corpus = JSON.parse(CORPUS_TEXT) as CorpusDocument;
const corpusCases = corpus.cases;
const corpusById = new Map<string, CorpusCase>(
  corpusCases.map((entry) => [entry.id, entry]),
);

const TMP_BASE = existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir();
const ARTIFACT_ROOT = mkdtempSync(join(TMP_BASE, "p110-19-language-"));
afterAll(() => {
  rmSync(ARTIFACT_ROOT, { recursive: true, force: true });
});

function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function pythonEnv(): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "/tmp",
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONNOUSERSITE: "1",
  };
}

function assertSpawnOk(result: SpawnSyncReturns<string>, label: string): void {
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `${label} failed (status ${String(result.status)}): ${String(result.stderr ?? result.stdout ?? "")}`,
    );
  }
}

interface StagedManifest {
  name: string;
  version: string;
  type: string;
  description: string;
  license: string;
  exports: { ".": string };
  files: string[];
  dependencies?: Record<string, string>;
}

function stagePackageTar(
  packageDir: string,
  manifest: StagedManifest,
  outPath: string,
): void {
  const slug = manifest.name.replace(/[^a-z0-9]+/giu, "-");
  const stageDir = join(ARTIFACT_ROOT, `stage-${slug}`);
  const packageRoot = join(stageDir, "package");
  mkdirSync(packageRoot, { recursive: true });
  cpSync(join(packageDir, "src"), join(packageRoot, "src"), { recursive: true });
  writeFileSync(
    join(packageRoot, "package.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );
  const result = spawnSync(
    "tar",
    ["-czf", outPath, "-C", stageDir, "package"],
    { encoding: "utf8" },
  );
  assertSpawnOk(result, `tar ${manifest.name}`);
}

const WHEEL_BUILDER = String.raw`
import base64
import hashlib
import sys
import zipfile
from pathlib import Path

repo = Path(sys.argv[1])
out = Path(sys.argv[2])
src = repo / "packages" / "sdk-python" / "cortex_memory"
files = {}
for path in sorted(src.rglob("*")):
    if not path.is_file():
        continue
    if "__pycache__" in path.parts or path.suffix in (".pyc", ".pyo"):
        continue
    arc = "cortex_memory/" + path.relative_to(src).as_posix()
    files[arc] = path.read_bytes()
metadata = (
    "Metadata-Version: 2.1\n"
    "Name: mocaos-cortex\n"
    "Version: 2.3.6\n"
    "Summary: Cortex v2 Python SDK\n"
    "Requires-Python: >=3.10\n"
).encode("utf-8")
wheel = (
    "Wheel-Version: 1.0\n"
    "Generator: p110-19-positive\n"
    "Root-Is-Purelib: true\n"
    "Tag: py3-none-any\n"
).encode("utf-8")
extras = {
    "mocaos_cortex-2.3.6.dist-info/METADATA": metadata,
    "mocaos_cortex-2.3.6.dist-info/WHEEL": wheel,
}
def record_line(arc, data):
    digest = "sha256=" + base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode("ascii")
    return f"{arc},{digest},{len(data)}"
records = []
with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED) as zf:
    for arc, data in sorted(files.items()):
        zf.writestr(arc, data, compress_type=zipfile.ZIP_DEFLATED)
        records.append(record_line(arc, data))
    for arc, data in sorted(extras.items()):
        zf.writestr(arc, data, compress_type=zipfile.ZIP_DEFLATED)
        records.append(record_line(arc, data))
    record_arc = "mocaos_cortex-2.3.6.dist-info/RECORD"
    records.append(record_arc + ",,")
    zf.writestr(record_arc, ("\n".join(records) + "\n").encode("utf-8"), compress_type=zipfile.ZIP_DEFLATED)
`;

function buildWheel(outPath: string): void {
  const result = spawnSync(
    "python3",
    ["-B", "-c", WHEEL_BUILDER, REPO_ROOT, outPath],
    {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      env: pythonEnv(),
    },
  );
  assertSpawnOk(result, "python wheel build");
}

function assertRuntimeMatrix(
  matrix: RuntimeMatrixOutput,
  runtime: "bun" | "python",
  artifacts: string[],
): Map<string, RuntimeVectorResult> {
  expect(matrix.runtime).toBe(runtime);
  expect(matrix.vectorCount).toBe(P110_WIRE_TOTAL);
  expect(matrix.familyCounts).toEqual(P110_WIRE_FAMILY_COUNTS);
  expect(matrix.childExitCode).toBe(0);
  expect(matrix.timedOut).toBe(false);
  expect(matrix.vectors).toHaveLength(P110_WIRE_TOTAL);
  const artifactHashes = new Set(
    artifacts.map((artifact) => sha256Hex(readFileSync(artifact))),
  );
  expect(artifactHashes.has(matrix.provenance.artifactSha256)).toBe(true);
  expect(
    artifacts.some((artifact) =>
      matrix.provenance.artifactPath.includes(basename(artifact)),
    ),
  ).toBe(true);
  expect(matrix.provenance.runtime).toBe(runtime);
  expect(matrix.provenance.artifactKind).toBe(
    runtime === "bun" ? "tarball" : "wheel",
  );
  expect(matrix.provenance.packageVersion).toBe("2.3.6");
  expect(matrix.provenance.packageName).toMatch(
    runtime === "python" ? /mocaos[-_]cortex/iu : /@mocaos\/cortex/iu,
  );
  expect(matrix.provenance.consumerDir.length).toBeGreaterThan(0);
  expect(matrix.provenance.moduleRealpath.length).toBeGreaterThan(0);
  expect(matrix.provenance.moduleRealpath.startsWith(REPO_ROOT)).toBe(false);
  for (const loaded of matrix.provenance.loadedModules) {
    expect(loaded.realpath.startsWith(REPO_ROOT)).toBe(false);
  }

  const byId = new Map<string, RuntimeVectorResult>();
  for (const vector of matrix.vectors) {
    expect(byId.has(vector.id)).toBe(false);
    byId.set(vector.id, vector);
    const entry = corpusById.get(vector.id);
    expect(entry).toBeDefined();
    if (entry === undefined) {
      throw new Error(`runtime matrix has unknown vector ${vector.id}`);
    }
    expect(vector.family as string).toBe(entry.family as string);
    const observation = vector.observation;
    expect(observation.ok).toBe(entry.expected.ok);
    if (entry.expected.ok) {
      expect(observation.code).toBeUndefined();
    } else {
      expect(typeof observation.code).toBe("string");
      expect((observation.code ?? "").trim().length).toBeGreaterThan(0);
    }
    if (entry.expected.code !== undefined) {
      expect(observation.code).toBe(entry.expected.code);
    }
    if (entry.expected.rendered !== undefined) {
      expect(observation.rendered).toBe(entry.expected.rendered);
    } else {
      expect(observation.rendered).toBeUndefined();
    }
    const canonical = canonicalObservationBytes(observation);
    expect(vector.canonicalBytes).toBe(canonical);
    expect(vector.canonicalSha256).toBe(sha256Hex(canonical));
    expect(vector.expectedMatched).toBe(true);
    if (!entry.expected.ok) {
      expect(canonical).toContain('"ok":false');
      expect(canonical).toContain(
        `"code":${JSON.stringify(observation.code ?? "")}`,
      );
    }
  }
  expect(byId.size).toBe(P110_WIRE_TOTAL);
  expect([...byId.keys()].sort()).toEqual(
    corpusCases.map((entry) => entry.id).sort(),
  );
  expect(matrix.matrixCanonicalBytes.length).toBeGreaterThan(0);
  expect(matrix.matrixCanonicalSha256).toBe(
    sha256Hex(matrix.matrixCanonicalBytes),
  );
  return byId;
}

describe("w110 p110-19 language positive controls", () => {
  test("canonical observation bytes, constants, provenance rejection and Rust marker", () => {
    expect(P110_LANGUAGE_SCHEMA).toBe("cortex/p110-language@1");
    expect(P110_WIRE_CORPUS_PATH).toBe(
      "evals/conformance/fixtures/p99-wire.json",
    );
    expect(P110_WIRE_CORPUS_SHA256).toBe(
      "aa61a1c2b3530f578615c050acc1717e3a6039446df69f86d21f3c4365c2811d",
    );
    expect(sha256Hex(readFileSync(CORPUS_PATH))).toBe(P110_WIRE_CORPUS_SHA256);
    expect(P110_WIRE_TOTAL).toBe(84);
    expect(P110_WIRE_FAMILY_COUNTS).toEqual({
      answer: 26,
      fence: 15,
      resolution: 19,
      restrictions: 24,
    });
    expect([...P110_RUNTIMES].sort()).toEqual(["bun", "python"]);

    const observation: WireObservation = {
      ok: false,
      code: "recall.unsupported",
      rendered: 'quote — é "x"',
    };
    const ordered = canonicalObservationBytes(observation);
    expect(ordered).toBe(
      '{"ok":false,"code":"recall.unsupported","rendered":"quote — é \\"x\\""}',
    );
    expect(
      canonicalObservationBytes({
        ok: true,
        rendered: "r",
        unsupported: false,
      }),
    ).toBe('{"ok":true,"rendered":"r","unsupported":false}');
    expect(canonicalObservationBytes({ ok: true })).toBe('{"ok":true}');

    const pythonProbe = [
      "import json, sys",
      "obj = json.loads(sys.argv[1])",
      "ordered = {k: obj[k] for k in ('ok', 'code', 'rendered', 'unsupported') if k in obj}",
      "sys.stdout.write(json.dumps(ordered, ensure_ascii=False, separators=(',', ':')))",
    ].join("\n");
    const python = spawnSync(
      "python3",
      ["-B", "-c", pythonProbe, JSON.stringify(observation)],
      { encoding: "utf8", env: pythonEnv() },
    );
    assertSpawnOk(python, "python canonical observation probe");
    expect(ordered).toBe(python.stdout);

    const rust = rustUncompiledMarker();
    expect(rust.status).toBe(P110_RUST_STATUS);
    expect(rust.status).toBe("uncompiled_source_reviewed_only");
    expect(rust.compiled).toBe(false);
    expect(rust.vectorsVerified).toBe(0);
    expect(Array.isArray(rust.sourceFilesReviewed)).toBe(true);
    expect(rust.sourceFilesReviewed.length).toBeGreaterThan(0);
    expect(
      rust.sourceFilesReviewed.some((path) =>
        path.includes("native/cortexd"),
      ),
    ).toBe(true);

    const syntheticBunRoot = join(ARTIFACT_ROOT, "synthetic-bun-consumer");
    const syntheticBunModule = join(
      syntheticBunRoot,
      "node_modules",
      "@mocaos",
      "cortex-core",
      "src",
      "index.ts",
    );
    mkdirSync(dirname(syntheticBunModule), { recursive: true });
    writeFileSync(syntheticBunModule, "export {};\n", "utf8");
    writeFileSync(
      join(
        syntheticBunRoot,
        "node_modules",
        "@mocaos",
        "cortex-core",
        "package.json",
      ),
      `${JSON.stringify({ name: "@mocaos/cortex-core", version: "2.3.6" })}\n`,
      "utf8",
    );
    const syntheticTarball = join(ARTIFACT_ROOT, "synthetic-core.tgz");
    writeFileSync(syntheticTarball, "synthetic tarball bytes\n", "utf8");
    const bunProvenance = {
      runtime: "bun",
      artifactKind: "tarball",
      artifactPath: syntheticTarball,
      artifactSha256: sha256Hex(readFileSync(syntheticTarball)),
      consumerDir: syntheticBunRoot,
      modulePath: syntheticBunModule,
      moduleRealpath: syntheticBunModule,
      packageName: "@mocaos/cortex-core",
      packageVersion: "2.3.6",
      loadedModules: [
        {
          name: "@mocaos/cortex-core",
          path: syntheticBunModule,
          realpath: syntheticBunModule,
        },
      ],
      workspacePathsRejected: [],
    };
    const validProvenance = validateInstalledProvenance(bunProvenance, {
      repoRoot: REPO_ROOT,
      consumerRoot: syntheticBunRoot,
    });
    expect(validProvenance.errors).toEqual([]);
    expect(validProvenance.ok).toBe(true);

    const workspaceMutant = {
      ...bunProvenance,
      moduleRealpath: join(
        REPO_ROOT,
        "packages",
        "sdk",
        "src",
        "index.ts",
      ),
    };
    const rejectedProvenance = validateInstalledProvenance(workspaceMutant, {
      repoRoot: REPO_ROOT,
      consumerRoot: syntheticBunRoot,
    });
    expect(rejectedProvenance.ok).toBe(false);
    expect(rejectedProvenance.errors.length).toBeGreaterThan(0);
  });

  test("real installed Bun and Python unittest consumers agree on all 84 verdicts, error codes and canonical bytes with Rust explicitly uncompiled", async () => {
    expect(sha256Hex(CORPUS_TEXT)).toBe(P110_WIRE_CORPUS_SHA256);
    expect(corpusCases).toHaveLength(84);
    const counts: Record<string, number> = {
      answer: 0,
      fence: 0,
      resolution: 0,
      restrictions: 0,
    };
    for (const entry of corpusCases) {
      counts[entry.family] = (counts[entry.family] ?? 0) + 1;
    }
    expect(counts).toEqual(P110_WIRE_FAMILY_COUNTS);
    expect(new Set(corpusCases.map((entry) => entry.id)).size).toBe(84);

    const coreTar = join(ARTIFACT_ROOT, "mocaos-cortex-core-2.3.6.tgz");
    stagePackageTar(
      join(REPO_ROOT, "packages", "core"),
      {
        name: "@mocaos/cortex-core",
        version: "2.3.6",
        type: "module",
        description: "Cortex v2 core engine",
        license: "Apache-2.0",
        exports: { ".": "./src/index.ts" },
        files: ["src"],
      },
      coreTar,
    );
    const sdkTar = join(ARTIFACT_ROOT, "mocaos-cortex-client-2.3.6.tgz");
    stagePackageTar(
      join(REPO_ROOT, "packages", "sdk"),
      {
        name: "@mocaos/cortex-client",
        version: "2.3.6",
        type: "module",
        description: "Cortex v2 TypeScript SDK",
        license: "Apache-2.0",
        exports: { ".": "./src/index.ts" },
        files: ["src"],
        dependencies: { "@mocaos/cortex-core": "2.3.6" },
      },
      sdkTar,
    );
    const wheelPath = join(
      ARTIFACT_ROOT,
      "mocaos_cortex-2.3.6-py3-none-any.whl",
    );
    buildWheel(wheelPath);

    expect(readFileSync(coreTar).length).toBeGreaterThan(0);
    expect(readFileSync(sdkTar).length).toBeGreaterThan(0);
    expect(readFileSync(wheelPath).length).toBeGreaterThan(0);

    const receipt: LanguageVerificationReceipt =
      await runP110LanguageVerification({
        repoRoot: REPO_ROOT,
        corpusPath: CORPUS_PATH,
        bunTarballs: [coreTar, sdkTar],
        pythonWheel: wheelPath,
        timeoutsMs: { bun: 120_000, python: 120_000 },
      });
    if (!receipt.ok || !receipt.passed) {
      throw new Error(
        `p110 language verification failed: ${receipt.reasons.join("; ")}`,
      );
    }
    expect(receipt.schema).toBe(P110_LANGUAGE_SCHEMA);
    expect(receipt.ok).toBe(true);
    expect(receipt.passed).toBe(true);
    expect(receipt.reasons).toEqual([]);
    expect(receipt.vectorsTotal).toBe(84);
    expect(receipt.familyCounts).toEqual(P110_WIRE_FAMILY_COUNTS);
    expect(receipt.provenance.bunInstalled).toBe(true);
    expect(receipt.provenance.pythonInstalled).toBe(true);
    expect(receipt.provenance.workspaceOnlyImportsRejected).toBe(true);
    expect(receipt.provenance.errors).toEqual([]);

    const bunById = assertRuntimeMatrix(receipt.bun, "bun", [coreTar, sdkTar]);
    const pythonById = assertRuntimeMatrix(receipt.python, "python", [
      wheelPath,
    ]);
    expect(bunById.size).toBe(84);
    expect(pythonById.size).toBe(84);

    for (const matrix of [receipt.bun, receipt.python]) {
      const check = validateInstalledProvenance(matrix.provenance, {
        repoRoot: REPO_ROOT,
        consumerRoot: matrix.provenance.consumerDir,
      });
      expect(check.errors).toEqual([]);
      expect(check.ok).toBe(true);
    }

    expect(receipt.parity.vectorsCompared).toBe(84);
    expect(receipt.parity.verdictsIdentical).toBe(true);
    expect(receipt.parity.canonicalBytesIdentical).toBe(true);
    expect(receipt.parity.mismatchedVectors).toEqual([]);
    expect(receipt.parity.expectedMismatches).toEqual([]);
    expect(receipt.bun.matrixCanonicalBytes).toBe(
      receipt.python.matrixCanonicalBytes,
    );
    expect(receipt.bun.matrixCanonicalSha256).toBe(
      receipt.python.matrixCanonicalSha256,
    );

    for (const entry of corpusCases) {
      const bunVector = bunById.get(entry.id);
      const pythonVector = pythonById.get(entry.id);
      expect(bunVector).toBeDefined();
      expect(pythonVector).toBeDefined();
      if (bunVector === undefined || pythonVector === undefined) {
        throw new Error(`missing vector ${entry.id}`);
      }
      expect(bunVector.observation).toEqual(pythonVector.observation);
      expect(bunVector.canonicalBytes).toBe(pythonVector.canonicalBytes);
      expect(bunVector.canonicalSha256).toBe(pythonVector.canonicalSha256);
      expect(bunVector.observation.ok).toBe(entry.expected.ok);
      expect(pythonVector.observation.ok).toBe(entry.expected.ok);
      expect(bunVector.observation.code).toBe(pythonVector.observation.code);
      if (entry.expected.code !== undefined) {
        expect(bunVector.observation.code).toBe(entry.expected.code);
        expect(pythonVector.observation.code).toBe(entry.expected.code);
        expect(bunVector.canonicalBytes).toContain(
          `"code":${JSON.stringify(entry.expected.code)}`,
        );
        expect(pythonVector.canonicalBytes).toBe(bunVector.canonicalBytes);
      }
      if (entry.expected.rendered !== undefined) {
        expect(bunVector.observation.rendered).toBe(entry.expected.rendered);
        expect(pythonVector.observation.rendered).toBe(entry.expected.rendered);
      }
    }

    expect(bunById.get("answer-one")?.observation).toEqual({ ok: true });
    expect(pythonById.get("answer-one")?.observation).toEqual({ ok: true });
    expect(bunById.get("answer-four")?.observation).toEqual({
      ok: false,
      code: "calls_recall_invalid",
    });
    expect(pythonById.get("answer-four")?.observation).toEqual({
      ok: false,
      code: "calls_recall_invalid",
    });
    expect(
      bunById.get("resolution-quote-not-verbatim")?.observation,
    ).toEqual({ ok: false, code: "citation_quote_not_verbatim" });
    expect(
      pythonById.get("resolution-quote-not-verbatim")?.observation,
    ).toEqual({ ok: false, code: "citation_quote_not_verbatim" });
    expect(
      bunById.get("restrictions-omit-one-field-receipt")?.observation,
    ).toEqual({ ok: false, code: "recall.unsupported" });
    expect(
      pythonById.get("restrictions-omit-one-field-receipt")?.observation,
    ).toEqual({ ok: false, code: "recall.unsupported" });

    const rust = receipt.rust;
    expect(rust.status).toBe(P110_RUST_STATUS);
    expect(rust.compiled).toBe(false);
    expect(rust.vectorsVerified).toBe(0);
    expect(rust.sourceFilesReviewed.length).toBeGreaterThan(0);
    expect(rust.reasons.length).toBeGreaterThan(0);
  }, 180_000);
});
