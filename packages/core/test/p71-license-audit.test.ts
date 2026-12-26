/**
 * Wave 71 — Apache-2.0 distribution audit and deterministic `models.lock`
 * builder. Hermetic fixture trees exercise every pass and negative control;
 * no workspace files are modified and no network is used.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  ALLOWED_THIRD_PARTY_LICENSES,
  LICENSE_AUDIT_SCHEMA,
  MODELS_LOCK_FILENAME,
  MODELS_LOCK_SCHEMA,
  OPTIONAL_MODEL_METADATA,
  PRODUCT_LICENSE,
  auditDistributionCompliance,
  buildModelsLockJson,
  buildModelsLockManifest,
  serializeModelsLockManifest,
  sha256Checksum,
} from "../../../scripts/release/p71-license-audit.ts";
import { ONNX_EMBEDDER_PRESETS } from "../src/onnx-embedder.ts";
import { ONNX_RERANKER_PRESETS } from "../src/cpu-reranker.ts";

const DEFAULT_TMP_ROOT =
  process.env.TMPDIR?.trim() || (existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir());
const SCRATCH = join(DEFAULT_TMP_ROOT, `p71-license-audit-test-${process.pid}`);
const ROOTS: string[] = [];
let caseNumber = 0;

afterAll(() => {
  for (const root of ROOTS) rmSync(root, { recursive: true, force: true });
  rmSync(SCRATCH, { recursive: true, force: true });
});

const APACHE = [
  "Apache License",
  "Version 2.0, January 2004",
  "http://www.apache.org/licenses/",
  "",
].join("\n");

const VALID_SHA = "a".repeat(64);
const OTHER_SHA = "b".repeat(64);

function put(root: string, rel: string, content: string): void {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function createFixture(): string {
  caseNumber += 1;
  const root = join(SCRATCH, `case-${caseNumber}`);
  ROOTS.push(root);

  put(root, "LICENSE", APACHE);

  put(
    root,
    "packages/core/package.json",
    JSON.stringify({ name: "@mocaos/cortex-core", version: "2.2.0", license: "Apache-2.0" }),
  );
  put(root, "packages/core/LICENSE", APACHE);
  put(root, "packages/core/src/index.ts", "export {};\n");

  put(
    root,
    "packages/mcp/package.json",
    JSON.stringify({
      name: "@mocaos/cortex-mcp",
      version: "2.2.0",
      license: "Apache-2.0",
      dependencies: { "@mocaos/cortex-core": "workspace:*", zod: "^3.24.2" },
    }),
  );
  put(root, "packages/mcp/LICENSE", APACHE);
  put(
    root,
    "packages/mcp/THIRD-PARTY-NOTICES.md",
    [
      "# Third-party notices",
      "",
      "zod — MIT",
      "Copyright (c) 2025 Colin McDonnell",
      "Permission is hereby granted, free of charge, to any person obtaining a copy.",
      "",
    ].join("\n"),
  );

  put(
    root,
    "node_modules/zod/package.json",
    JSON.stringify({ name: "zod", version: "3.25.76", license: "MIT" }),
  );

  put(
    root,
    "packages/sdk-python/pyproject.toml",
    [
      "[build-system]",
      'requires = ["setuptools>=68"]',
      "",
      "[project]",
      'name = "mocaos-cortex"',
      'version = "2.2.0"',
      'license = "Apache-2.0"',
      'license-files = ["LICENSE"]',
      "",
    ].join("\n"),
  );
  put(root, "packages/sdk-python/LICENSE", APACHE);

  put(
    root,
    "packages/adapters/hermes/plugin.yaml",
    ["name: cortex", "version: 2.2.0", "license: Apache-2.0", ""].join("\n"),
  );
  put(root, "packages/adapters/hermes/LICENSE", APACHE);

  put(
    root,
    "deploy/coolify/Dockerfile.cortex",
    [
      "FROM docker.io/oven/bun:1.2.22-slim AS build",
      "WORKDIR /app",
      "COPY . .",
      "FROM docker.io/oven/bun:1.2.22-slim",
      "WORKDIR /app",
      'LABEL org.opencontainers.image.licenses="Apache-2.0"',
      "COPY LICENSE /app/LICENSE",
      "COPY THIRD-PARTY-NOTICES.md /app/THIRD-PARTY-NOTICES.md",
      "COPY --from=build /out/cortex.js /app/cortex.js",
      "",
    ].join("\n"),
  );
  return root;
}

function codes(root: string): string[] {
  return auditDistributionCompliance(root).findings.map((finding) => finding.code);
}

describe("distribution compliance audit — compliant fixture", () => {
  test("passes all distribution checks", () => {
    const root = createFixture();
    const report = auditDistributionCompliance(root);
    expect(report.schema).toBe(LICENSE_AUDIT_SCHEMA);
    expect(report.ok).toBe(true);
    expect(report.errorCount).toBe(0);
    expect(report.checked.rootLicense).toBe(true);
    expect(report.checked.npmPackages).toEqual(["packages/core", "packages/mcp"]);
    expect(report.checked.pythonProjects).toEqual(["packages/sdk-python"]);
    expect(report.checked.hermesPlugins).toEqual(["packages/adapters/hermes"]);
    expect(report.checked.dockerfiles).toEqual(["deploy/coolify/Dockerfile.cortex"]);
    expect(report.checked.productModelWeights).toEqual([]);
    expect(report.checked.productDatasets).toEqual([]);
    expect(report.findings).toEqual([]);
    expect(report.bundledThirdParty).toEqual([
      {
        packageName: "packages/mcp",
        dependency: "zod",
        license: "MIT",
        notice: "packages/mcp/THIRD-PARTY-NOTICES.md",
        ok: true,
      },
    ]);
    expect([...ALLOWED_THIRD_PARTY_LICENSES]).toContain("MIT");
    expect(PRODUCT_LICENSE).toBe("Apache-2.0");
  });

  test("MIT zod notice is required even when installed metadata is absent (fallback)", () => {
    const root = createFixture();
    rmSync(join(root, "node_modules/zod/package.json"));
    const report = auditDistributionCompliance(root);
    expect(report.ok).toBe(true);
    expect(report.bundledThirdParty[0]?.license).toBe("MIT");
    expect(report.bundledThirdParty[0]?.ok).toBe(true);
  });
});

describe("distribution compliance audit — npm and bundled notices", () => {
  test("missing package LICENSE and wrong manifest license fail", () => {
    const root = createFixture();
    rmSync(join(root, "packages/core/LICENSE"));
    put(
      root,
      "packages/mcp/package.json",
      JSON.stringify({ name: "@mocaos/cortex-mcp", version: "2.2.0", license: "MIT" }),
    );
    const found = codes(root);
    expect(found).toContain("npm_license_missing");
    expect(found).toContain("npm_license_field_mismatch");
  });

  test("missing bundled zod notice fails; incomplete notice fails", () => {
    const missingRoot = createFixture();
    rmSync(join(missingRoot, "packages/mcp/THIRD-PARTY-NOTICES.md"));
    const missing = auditDistributionCompliance(missingRoot);
    expect(missing.ok).toBe(false);
    expect(missing.findings.map((finding) => finding.code)).toContain("bundled_dependency_notice_missing");
    expect(missing.bundledThirdParty[0]).toMatchObject({ dependency: "zod", license: "MIT", ok: false });

    const incompleteRoot = createFixture();
    put(incompleteRoot, "packages/mcp/THIRD-PARTY-NOTICES.md", "Third-party software licensed under MIT.\n");
    expect(codes(incompleteRoot)).toContain("bundled_dependency_notice_incomplete");
  });

  test("non-allowlisted bundled license fails", () => {
    const root = createFixture();
    put(
      root,
      "node_modules/zod/package.json",
      JSON.stringify({ name: "zod", version: "3.25.76", license: "GPL-3.0-only" }),
    );
    put(
      root,
      "packages/mcp/THIRD-PARTY-NOTICES.md",
      "zod — GPL-3.0-only\nCopyright (c) 2025\nPermission is hereby granted.\n",
    );
    expect(codes(root)).toContain("bundled_dependency_license_not_allowed");
  });
});

describe("distribution compliance audit — Python, Hermes, Docker, root", () => {
  test("Python wheel metadata requires license-files and an existing license file", () => {
    const missingKey = createFixture();
    put(
      missingKey,
      "packages/sdk-python/pyproject.toml",
      ['[project]', 'name = "mocaos-cortex"', 'license = "Apache-2.0"', ""].join("\n"),
    );
    expect(codes(missingKey)).toContain("python_license_files_missing");

    const missingFile = createFixture();
    put(
      missingFile,
      "packages/sdk-python/pyproject.toml",
      ['[project]', 'name = "mocaos-cortex"', 'license = "Apache-2.0"', 'license-files = ["LICENSE-MISSING"]', ""].join(
        "\n",
      ),
    );
    expect(codes(missingFile)).toContain("python_license_file_missing");
  });

  test("Hermes plugin directory requires its LICENSE", () => {
    const root = createFixture();
    rmSync(join(root, "packages/adapters/hermes/LICENSE"));
    expect(codes(root)).toContain("hermes_license_missing");
  });

  test("Dockerfile must copy LICENSE into the final image stage", () => {
    const root = createFixture();
    put(
      root,
      "deploy/coolify/Dockerfile.cortex",
      [
        "FROM docker.io/oven/bun:1.2.22-slim AS build",
        "COPY . .",
        "COPY LICENSE /app/LICENSE",
        "FROM docker.io/oven/bun:1.2.22-slim",
        "COPY --from=build /out/cortex.js /app/cortex.js",
        "",
      ].join("\n"),
    );
    expect(codes(root)).toContain("dockerfile_license_missing");
  });

  test("root LICENSE must exist and carry Apache-2.0", () => {
    const root = createFixture();
    put(root, "LICENSE", "MIT License\n");
    const found = codes(root);
    expect(found).toContain("root_license_not_apache_2_0");
  });
});

describe("distribution compliance audit — model and dataset separation", () => {
  test("product trees must not bundle model weights or datasets", () => {
    const root = createFixture();
    put(root, "packages/core/model.onnx", "binary");
    put(root, "packages/sdk-python/data.parquet", "binary");
    const report = auditDistributionCompliance(root);
    expect(report.ok).toBe(false);
    expect(report.checked.productModelWeights).toEqual(["packages/core/model.onnx"]);
    expect(report.checked.productDatasets).toEqual(["packages/sdk-python/data.parquet"]);
    expect(report.findings.map((finding) => finding.code)).toContain("model_weights_in_product_tree");
    expect(report.findings.map((finding) => finding.code)).toContain("dataset_in_product_tree");
  });

  test("optional top-level models/datasets require their own licence notice", () => {
    const root = createFixture();
    put(root, "models/weights.onnx", "weights");
    put(root, "datasets/eval.parquet", "rows");
    const report = auditDistributionCompliance(root);
    expect(report.checked.externalModelAssets).toEqual(["models/weights.onnx"]);
    expect(report.checked.externalDatasetAssets).toEqual(["datasets/eval.parquet"]);
    expect(report.findings.map((finding) => finding.code)).toContain("external_models_license_missing");
    expect(report.findings.map((finding) => finding.code)).toContain("external_datasets_license_missing");

    put(root, "models/LICENSE", "Model licence terms\n");
    put(root, "datasets/NOTICE", "Dataset licence terms\n");
    expect(auditDistributionCompliance(root).ok).toBe(true);
  });

  test("models.lock validates schema, checksums and code-matching precision", () => {
    const root = createFixture();
    const fp32 = OPTIONAL_MODEL_METADATA.find((model) => model.precision === "fp32");
    expect(fp32).toBeDefined();
    const matching = buildModelsLockManifest(
      OPTIONAL_MODEL_METADATA.map((model) => ({
        id: model.id,
        revision: "main",
        precision: model.precision,
        license: model.license,
        lineage: model.lineage,
        sha256: VALID_SHA,
      })),
    );
    put(root, MODELS_LOCK_FILENAME, serializeModelsLockManifest(matching));
    const matchingReport = auditDistributionCompliance(root);
    expect(matchingReport.findings.filter((finding) => finding.scope === "models")).toEqual([]);

    const manifest = buildModelsLockManifest([
      {
        id: fp32?.id,
        revision: "main",
        precision: "q8",
        license: fp32?.license,
        lineage: "test lineage",
        sha256: VALID_SHA,
      },
    ]);
    put(root, MODELS_LOCK_FILENAME, serializeModelsLockManifest(manifest));
    expect(codes(root)).toContain("models_lock_precision_mismatch");

    put(
      root,
      MODELS_LOCK_FILENAME,
      JSON.stringify({ ...manifest, schema: "cortex/models-lock@2", weightsBundled: true }),
    );
    const found = codes(root);
    expect(found).toContain("models_lock_schema_mismatch");
    expect(found).toContain("models_lock_weights_bundled");
  });
});

describe("models.lock manifest builder", () => {
  test("deterministic ordering, canonical fields and SHA-256 checksums", () => {
    const first = {
      id: "org/model-a",
      revision: "rev-2",
      precision: "fp32" as const,
      license: "Apache-2.0",
      lineage: "Lineage A",
      sha256: "ABCDEF".padEnd(64, "0"),
      role: "embedding",
      dim: 384,
      sizeBytes: 1234,
      artifacts: [
        { path: "onnx/model.onnx", sha256: VALID_SHA },
        { path: "config.json", sha256: OTHER_SHA },
      ],
    };
    const second = {
      modelId: "org/model-b",
      revision: "rev-1",
      dtype: "q8",
      license: "MIT",
      notes: "Lineage B",
      checksum: OTHER_SHA,
    };
    const forward = buildModelsLockManifest([first, second]);
    const reversed = buildModelsLockManifest([second, first]);

    expect(forward.schema).toBe(MODELS_LOCK_SCHEMA);
    expect(forward.productLicense).toBe("Apache-2.0");
    expect(forward.weightsBundled).toBe(false);
    expect(forward.models.map((model) => model.id)).toEqual(["org/model-a", "org/model-b"]);
    expect(forward.models[0]).toMatchObject({
      id: "org/model-a",
      revision: "rev-2",
      precision: "fp32",
      license: "Apache-2.0",
      lineage: "Lineage A",
      sha256: `abcdef${"0".repeat(58)}`,
      optional: true,
      bundled: false,
      role: "embedding",
      dim: 384,
      sizeBytes: 1234,
    });
    expect(forward.models[0]?.artifacts?.map((artifact) => artifact.path)).toEqual([
      "config.json",
      "onnx/model.onnx",
    ]);
    expect(forward.models[1]).toMatchObject({
      id: "org/model-b",
      precision: "q8",
      license: "MIT",
      lineage: "Lineage B",
      sha256: OTHER_SHA,
      optional: true,
      bundled: false,
    });
    expect(JSON.stringify(forward)).toBe(JSON.stringify(reversed));
    expect(buildModelsLockJson([first, second])).toBe(serializeModelsLockManifest(reversed));
    expect(JSON.parse(serializeModelsLockManifest(forward))).toEqual(forward);
    expect(serializeModelsLockManifest(forward).endsWith("\n")).toBe(true);
    expect(sha256Checksum("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  test("invalid precision, checksum, lineage, duplicates and bundled flags fail closed", () => {
    const base = {
      id: "org/model",
      revision: "main",
      precision: "fp32",
      license: "MIT",
      lineage: "note",
      sha256: VALID_SHA,
    };
    expect(() => buildModelsLockManifest([{ ...base, precision: "int8" }])).toThrow(/precision/u);
    expect(() => buildModelsLockManifest([{ ...base, sha256: "not-a-sha" }])).toThrow(/sha256/u);
    expect(() => buildModelsLockManifest([{ ...base, lineage: "   " }])).toThrow(/lineage/u);
    expect(() => buildModelsLockManifest([{ ...base, bundled: true }])).toThrow(/optional external/u);
    expect(() => buildModelsLockManifest([base, { ...base }])).toThrow(/duplicate/u);
  });

  test("OPTIONAL_MODEL_METADATA matches the actual core preset precision and license", () => {
    const neutralEmbedders = ["granite-97m", "mozilla-en-de", "multilingual-e5-small"];
    const neutralRerankers = ["ms-marco-minilm", "bge-reranker-base"];
    const expectedCount = neutralEmbedders.length + neutralRerankers.length;
    expect(OPTIONAL_MODEL_METADATA).toHaveLength(expectedCount);
    for (const preset of neutralEmbedders) {
      const item = ONNX_EMBEDDER_PRESETS[preset];
      expect(item).toBeDefined();
      const metadata = OPTIONAL_MODEL_METADATA.find(
        (entry) => entry.preset === preset && entry.role === "embedding",
      );
      expect(metadata?.id).toBe(item?.model);
      expect(metadata?.precision).toBe(item?.dtype ?? "q8");
      expect(metadata?.license).toBe(item?.license ?? "UNKNOWN");
      expect(metadata?.dim).toBe(item?.dim);
      expect(metadata?.lineage.length).toBeGreaterThan(0);
    }
    for (const preset of neutralRerankers) {
      const item = ONNX_RERANKER_PRESETS[preset];
      expect(item).toBeDefined();
      const metadata = OPTIONAL_MODEL_METADATA.find(
        (entry) => entry.preset === preset && entry.role === "reranker",
      );
      expect(metadata?.id).toBe(item?.model);
      expect(metadata?.precision).toBe(item?.dtype ?? "q8");
      expect(metadata?.license).toBe(item?.license ?? "UNKNOWN");
      expect(metadata?.lineage.length).toBeGreaterThan(0);
    }
    for (const metadata of OPTIONAL_MODEL_METADATA) {
      const table = metadata.role === "embedding" ? ONNX_EMBEDDER_PRESETS : ONNX_RERANKER_PRESETS;
      expect(table[metadata.preset]).toBeDefined();
    }
    expect(
      OPTIONAL_MODEL_METADATA.every((entry) =>
        (["fp32", "fp16", "q8", "q4"] as const).includes(entry.precision),
      ),
    ).toBe(true);
  });
});
