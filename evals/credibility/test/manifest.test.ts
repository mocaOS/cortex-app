import { describe, expect, test } from "bun:test";

import {
  BENCHMARK_MANIFEST_SCHEMA,
  MODEL_ROLE_NAMES,
  PLACEHOLDER_EXECUTED_AT,
  buildBenchmarkManifest,
  canonicalJson,
  computeContentDigest,
  computeManifestDigest,
  renderManifestMarkdown,
  scanManifestLeaks,
  sha256Hex,
  verifyBenchmarkManifest,
  type BenchmarkManifest,
  type BuildBenchmarkManifestInput,
  type ManifestLeakKind,
  type RunAccountingReceipt,
  type SuiteResultReceipt,
} from "../src/manifest.ts";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

function baseInput(
  overrides: Partial<BuildBenchmarkManifestInput> = {},
): BuildBenchmarkManifestInput {
  const base: BuildBenchmarkManifestInput = {
    gitCommit: "2f7e6bd0123456789abcdef0123456789abcdef0",
    gitDirty: false,
    cortexVersion: "2.3.0",
    executedAt: "2026-12-17T12:34:56.789Z",
    profile: "reproduce",
    status: "complete",
    datasets: [
      {
        id: "beir-scifact",
        origin: "external",
        upstreamRef: "https://github.com/beir-cellar/beir",
        license: "CC-BY-4.0",
        accessStatus: "public",
        contentSha256: SHA_A,
        splitHash: SHA_B,
        splitRule: "official-test",
        nDocuments: 5183,
        nQueries: 300,
      },
      {
        id: "tier-ladder-cortex-authored",
        origin: "cortex_authored",
        upstreamRef: "evals/tier-ladder",
        license: "Apache-2.0",
        accessStatus: "bundled",
        contentSha256: SHA_A,
        splitHash: SHA_B,
        splitRule: "standard-queries-v1",
        nDocuments: 120,
        nQueries: 60,
      },
    ],
    models: {
      embedder: { model: "bge-small-en-v1.5", revision: "abc123" },
      embedderDim: 384,
      reranker: { model: "bge-reranker-v2-m3" },
      ingestModel: "gpt-4o-mini",
      decomposerModel: { model: "gpt-4o-mini" },
      readerModel: { model: "gpt-4o-mini" },
      judgeModel: { model: "gpt-4o-mini" },
    },
    flags: {
      queryPrefix: true,
      rerankPrefix: false,
      noDecomposer: false,
      cacheOff: true,
      ablation: "none",
    },
    environment: {
      runtime: "bun 1.2.22",
      os: "linux",
      arch: "x64",
      cpuCount: 8,
      totalMemoryMb: 8192,
    },
    seeds: { bootstrapSeed: 42, samplingSeed: 42, resamples: 2000 },
    accounting: {
      wallMs: 12345,
      ingestMs: 1000,
      enrichMs: 2000,
      queryMs: 3000,
      embedTexts: 600,
      rerankCalls: 120,
      llmCalls: 10,
      inputTokens: 4000,
      outputTokens: 1000,
      providerErrors: 0,
      skippedCases: 0,
      failedCases: 0,
    },
    suites: [
      {
        id: "scifact-ndcg10",
        origin: "external",
        n: 300,
        primaryMetric: "ndcg_cut.10",
        score: 0.7123,
        ci95: [0.66, 0.76],
        wins: 150,
        losses: 120,
        ties: 30,
        status: "complete",
      },
      {
        id: "tier-ladder-5core",
        origin: "cortex_authored",
        n: 60,
        primaryMetric: "core5_pass_rate",
        score: 0.93,
        ci95: [0.84, 0.97],
        lowSampleWarning: false,
        status: "complete",
      },
    ],
  };
  return { ...base, ...overrides };
}

function withAccounting(
  partial: Partial<RunAccountingReceipt>,
  overrides: Partial<BuildBenchmarkManifestInput> = {},
): BuildBenchmarkManifestInput {
  const input = baseInput(overrides);
  return { ...input, accounting: { ...input.accounting, ...partial } };
}

function validManifest(
  overrides: Partial<BuildBenchmarkManifestInput> = {},
): BenchmarkManifest {
  return buildBenchmarkManifest(baseInput(overrides));
}

function cloneManifest(manifest: BenchmarkManifest): BenchmarkManifest {
  return JSON.parse(JSON.stringify(manifest)) as BenchmarkManifest;
}

function resign(manifest: BenchmarkManifest): BenchmarkManifest {
  const next = cloneManifest(manifest);
  next.manifestSha256 = computeManifestDigest(next);
  return next;
}

describe("canonical JSON and hashing", () => {
  test("sorts object keys recursively and emits compact deterministic JSON", () => {
    const value = {
      b: 1,
      a: { d: 4, c: [3, { z: 1, y: 2 }] },
    };
    expect(canonicalJson(value)).toBe(
      '{"a":{"c":[3,{"y":2,"z":1}],"d":4},"b":1}',
    );
    expect(canonicalJson({ a: value.a, b: 1 })).toBe(canonicalJson(value));
  });

  test("omits undefined object properties and maps undefined array entries to null", () => {
    expect(
      canonicalJson({
        a: undefined,
        b: [1, undefined, { d: undefined, c: 2 }],
      }),
    ).toBe('{"b":[1,null,{"c":2}]}');
  });

  test("rejects non-finite numbers and cycles", () => {
    expect(() => canonicalJson({ x: Number.NaN })).toThrow();
    expect(() => canonicalJson({ x: Number.POSITIVE_INFINITY })).toThrow();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => canonicalJson(cyclic)).toThrow();
  });

  test("sha256Hex matches standard test vectors", () => {
    expect(sha256Hex("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(sha256Hex(new TextEncoder().encode("abc"))).toBe(sha256Hex("abc"));
  });

  test("computeContentDigest is independent of object key order", () => {
    const first = computeContentDigest({ b: 2, a: { c: 3, d: 4 } });
    const second = computeContentDigest({ a: { d: 4, c: 3 }, b: 2 });
    expect(first).toBe(second);
    expect(first).toBe(
      sha256Hex(canonicalJson({ a: { c: 3, d: 4 }, b: 2 })),
    );
  });
});

describe("buildBenchmarkManifest", () => {
  test("builds a complete, canonical-eligible manifest with a verifiable digest", () => {
    const input = baseInput();
    const manifest = buildBenchmarkManifest(input);

    expect(manifest.schema).toBe(BENCHMARK_MANIFEST_SCHEMA);
    expect(manifest.canonicalEligible).toBe(true);
    expect(manifest.manifestSha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(manifest.manifestSha256).toBe(computeManifestDigest(manifest));
    expect("allowHistoricalTimestamp" in manifest).toBe(false);
    expect(manifest.models.ingestModel.model).toBe("gpt-4o-mini");
    expect(manifest.models.ingestModel.degraded).toBe(false);
    expect(manifest.suites[0]?.lowSampleWarning).toBeUndefined();

    const result = verifyBenchmarkManifest(manifest);
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.canonicalEligible).toBe(true);
    expect(result.externalSuites).toEqual(["scifact-ndcg10"]);
    expect(result.authoredSuites).toEqual(["tier-ladder-5core"]);
  });

  test("does not mutate its input and clones nested collections", () => {
    const input = baseInput();
    const snapshot = JSON.stringify(input);
    const manifest = buildBenchmarkManifest(input);
    expect(JSON.stringify(input)).toBe(snapshot);

    input.flags.queryPrefix = false;
    const firstSuite = input.suites[0];
    if (!firstSuite) throw new Error("missing fixture suite");
    firstSuite.score = 0.1;
    expect(manifest.flags.queryPrefix).toBe(true);
    expect(manifest.suites[0]?.score).toBe(0.7123);
    expect(manifest.manifestSha256).toBe(computeManifestDigest(manifest));
  });

  test("rejects placeholder and invalid executedAt timestamps", () => {
    expect(() =>
      buildBenchmarkManifest(
        baseInput({ executedAt: PLACEHOLDER_EXECUTED_AT }),
      ),
    ).toThrow(/predates/u);
    expect(() =>
      buildBenchmarkManifest(
        baseInput({ executedAt: "2026-11-30T23:59:59.999Z" }),
      ),
    ).toThrow(/predates/u);
    for (const bad of [
      "not-a-date",
      "2026-12-17T12:00:00",
      "2026-12-17",
      "2026-13-01T00:00:00.000Z",
    ]) {
      expect(() =>
        buildBenchmarkManifest(baseInput({ executedAt: bad })),
      ).toThrow(/valid ISO-8601/u);
    }
    expect(() =>
      buildBenchmarkManifest(baseInput({ executedAt: "2026-12-01T00:00:00.000Z" })),
    ).not.toThrow();
  });

  test("allows non-placeholder historical timestamps only with explicit opt-in and rejects placeholder in verify", () => {
    const historicalTs = "2026-11-15T12:00:00.000Z";
    const manifest = buildBenchmarkManifest(
      baseInput({
        executedAt: historicalTs,
        allowHistoricalTimestamp: true,
      }),
    );
    expect(manifest.executedAt).toBe(historicalTs);
    const result = verifyBenchmarkManifest(manifest);
    expect(result.ok).toBe(true);
    expect(result.warnings.some((w) => w.includes("predates"))).toBe(true);

    const placeholderManifest = buildBenchmarkManifest(
      baseInput({
        executedAt: PLACEHOLDER_EXECUTED_AT,
        allowHistoricalTimestamp: true,
      }),
    );
    const placeholderVerify = verifyBenchmarkManifest(placeholderManifest);
    expect(placeholderVerify.ok).toBe(false);
    expect(placeholderVerify.errors.some((e) => e.includes("placeholder"))).toBe(true);
    expect(() =>
      buildBenchmarkManifest(
        baseInput({ executedAt: "garbage", allowHistoricalTimestamp: true }),
      ),
    ).toThrow(/valid ISO-8601/u);
  });

  test("auto-flags lowSampleWarning for suites with n < 30", () => {
    const low: SuiteResultReceipt = {
      id: "small-suite",
      origin: "external",
      n: 29,
      primaryMetric: "accuracy",
      score: 0.8,
      lowSampleWarning: false,
      status: "complete",
    };
    const manifest = validManifest({ suites: [low] });
    expect(manifest.suites[0]?.lowSampleWarning).toBe(true);
    const result = verifyBenchmarkManifest(manifest);
    expect(result.ok).toBe(true);
    expect(result.warnings.some((w) => w.includes("lowSampleWarning"))).toBe(
      true,
    );

    const threshold: SuiteResultReceipt = {
      id: "threshold-suite",
      origin: "cortex_authored",
      n: 30,
      primaryMetric: "accuracy",
      score: 0.8,
      lowSampleWarning: false,
      status: "complete",
    };
    const atThreshold = validManifest({ suites: [threshold] });
    expect(atThreshold.suites[0]?.lowSampleWarning).toBe(false);
  });
});

describe("canonicalEligible gating", () => {
  test("is false for a dirty working tree", () => {
    const manifest = validManifest({ gitDirty: true });
    expect(manifest.canonicalEligible).toBe(false);
    const result = verifyBenchmarkManifest(manifest);
    expect(result.ok).toBe(true);
    expect(result.canonicalEligible).toBe(false);
    expect(result.warnings.some((w) => w.includes("dirty"))).toBe(true);
  });

  test("is false when providerErrors > 0", () => {
    const manifest = buildBenchmarkManifest(
      withAccounting({ providerErrors: 1 }),
    );
    expect(manifest.canonicalEligible).toBe(false);
    const result = verifyBenchmarkManifest(manifest);
    expect(result.ok).toBe(true);
    expect(result.canonicalEligible).toBe(false);
    expect(result.warnings.some((w) => w.includes("providerErrors"))).toBe(
      true,
    );
  });

  test("is false unless the run status is complete", () => {
    for (const status of ["partial", "degraded", "failed"] as const) {
      const manifest = validManifest({ status });
      expect(manifest.canonicalEligible).toBe(false);
      expect(verifyBenchmarkManifest(manifest).ok).toBe(true);
    }
  });

  test("is false when any suite is not complete", () => {
    for (const status of ["partial", "degraded", "failed", "skipped"] as const) {
      const suite: SuiteResultReceipt = {
        id: "external-suite",
        origin: "external",
        n: 60,
        primaryMetric: "accuracy",
        score: 0.5,
        status,
      };
      const manifest = validManifest({ suites: [suite] });
      expect(manifest.canonicalEligible).toBe(false);
      const result = verifyBenchmarkManifest(manifest);
      expect(result.ok).toBe(true);
      expect(result.canonicalEligible).toBe(false);
      expect(result.warnings.some((w) => w.includes(status))).toBe(true);
    }
  });

  test("is false when any model role is degraded", () => {
    for (const role of MODEL_ROLE_NAMES) {
      const input = baseInput();
      input.models[role] = {
        model: "degraded-model",
        degraded: true,
        degradedReason: "onnx fallback to cpu",
      };
      const manifest = buildBenchmarkManifest(input);
      expect(manifest.canonicalEligible).toBe(false);
      expect(manifest.models[role].degraded).toBe(true);
      expect(manifest.models[role].degradedReason).toBe(
        "onnx fallback to cpu",
      );
      const result = verifyBenchmarkManifest(manifest);
      expect(result.ok).toBe(true);
      expect(result.canonicalEligible).toBe(false);
      expect(
        result.warnings.some(
          (w) => w.includes(role) && w.includes("degraded"),
        ),
      ).toBe(true);
    }
  });

  test("is always false for the zero-key smoke profile", () => {
    const manifest = validManifest({ profile: "smoke" });
    expect(manifest.canonicalEligible).toBe(false);
    const result = verifyBenchmarkManifest(manifest);
    expect(result.ok).toBe(true);
    expect(result.canonicalEligible).toBe(false);

    const forged = cloneManifest(manifest);
    forged.canonicalEligible = true;
    const forgedResult = verifyBenchmarkManifest(resign(forged));
    expect(forgedResult.ok).toBe(false);
    expect(
      forgedResult.errors.some((e) => e.includes("canonicalEligible")),
    ).toBe(true);
  });

  test("is true only when every gate passes", () => {
    const manifest = validManifest();
    expect(manifest.canonicalEligible).toBe(true);
    expect(verifyBenchmarkManifest(manifest).canonicalEligible).toBe(true);
  });
});

describe("digest tamper detection", () => {
  test("detects a mutated suite score", () => {
    const manifest = cloneManifest(validManifest());
    const suite = manifest.suites[0];
    if (!suite) throw new Error("missing suite");
    suite.score = 0.9999;
    const result = verifyBenchmarkManifest(manifest);
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes("manifestSha256 mismatch"))).toBe(
      true,
    );
  });

  test("detects a mutated nested field and a forged digest", () => {
    const manifest = cloneManifest(validManifest());
    manifest.accounting.wallMs = 1;
    expect(verifyBenchmarkManifest(manifest).ok).toBe(false);

    const forged = cloneManifest(validManifest());
    forged.manifestSha256 = "f".repeat(64);
    const result = verifyBenchmarkManifest(forged);
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes("manifestSha256 mismatch"))).toBe(
      true,
    );
  });

  test("detects canonicalEligible inconsistency even when the digest is recomputed", () => {
    const dirty = cloneManifest(validManifest({ gitDirty: true }));
    dirty.canonicalEligible = true;
    const dirtyResult = verifyBenchmarkManifest(resign(dirty));
    expect(dirtyResult.ok).toBe(false);
    expect(
      dirtyResult.errors.some((e) => e.includes("canonicalEligible")),
    ).toBe(true);
    expect(dirtyResult.canonicalEligible).toBe(false);

    const clean = cloneManifest(validManifest());
    clean.canonicalEligible = false;
    const cleanResult = verifyBenchmarkManifest(resign(clean));
    expect(cleanResult.ok).toBe(false);
    expect(
      cleanResult.errors.some((e) => e.includes("canonicalEligible")),
    ).toBe(true);
    expect(cleanResult.canonicalEligible).toBe(true);
  });
});

describe("verifyBenchmarkManifest validation", () => {
  test("rejects non-object manifests", () => {
    for (const bad of [null, [], "manifest", 42]) {
      const result = verifyBenchmarkManifest(bad);
      expect(result.ok).toBe(false);
      expect(result.errors).toContain("manifest must be a JSON object");
      expect(result.canonicalEligible).toBe(false);
      expect(result.externalSuites).toEqual([]);
      expect(result.authoredSuites).toEqual([]);
    }
  });

  test("validates schema and required fields", () => {
    const raw = cloneManifest(validManifest()) as unknown as Record<
      string,
      unknown
    >;
    raw.schema = "cortex/benchmark-manifest@0";
    delete raw.gitCommit;
    raw.status = "unknown";
    const result = verifyBenchmarkManifest(raw);
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes("schema must be"))).toBe(true);
    expect(result.errors.some((e) => e.includes("gitCommit"))).toBe(true);
    expect(result.errors.some((e) => e.includes("status must be"))).toBe(true);
  });

  test("rejects negative counts and inconsistent lowSampleWarning", () => {
    const raw = cloneManifest(validManifest()) as unknown as Record<
      string,
      unknown
    >;
    const accounting = raw.accounting as Record<string, unknown>;
    accounting.providerErrors = -1;
    accounting.llmCalls = 1.5;
    const suites = raw.suites as Array<Record<string, unknown>>;
    const firstSuite = suites[0];
    if (!firstSuite) throw new Error("missing suite");
    firstSuite.n = 12;
    firstSuite.lowSampleWarning = false;
    firstSuite.wins = -2;
    const datasets = raw.datasets as Array<Record<string, unknown>>;
    const firstDataset = datasets[0];
    if (!firstDataset) throw new Error("missing dataset");
    firstDataset.nQueries = -5;
    firstDataset.contentSha256 = "not-a-digest";
    const result = verifyBenchmarkManifest(raw);
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes("accounting.providerErrors"))).toBe(
      true,
    );
    expect(result.errors.some((e) => e.includes("accounting.llmCalls"))).toBe(
      true,
    );
    expect(result.errors.some((e) => e.includes("lowSampleWarning"))).toBe(true);
    expect(result.errors.some((e) => e.includes("wins"))).toBe(true);
    expect(result.errors.some((e) => e.includes("datasets[0].nQueries"))).toBe(
      true,
    );
    expect(
      result.errors.some((e) => e.includes("datasets[0].contentSha256")),
    ).toBe(true);
  });

  test("validates suite origins, duplicates, and confidence intervals", () => {
    const manifest = cloneManifest(validManifest());
    const first = manifest.suites[0];
    if (!first) throw new Error("missing suite");
    first.origin = "internal" as unknown as BenchmarkManifest["suites"][number]["origin"];
    first.ci95 = [0.9, 0.1];
    const result = verifyBenchmarkManifest(resign(manifest));
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes(".origin must be"))).toBe(true);
    expect(result.errors.some((e) => e.includes("ci95"))).toBe(true);

    const duplicate = cloneManifest(validManifest());
    const second = duplicate.suites[1];
    if (!second) throw new Error("missing suite");
    second.id = "scifact-ndcg10";
    const duplicateResult = verifyBenchmarkManifest(resign(duplicate));
    expect(duplicateResult.ok).toBe(false);
    expect(duplicateResult.errors.some((e) => e.includes("duplicates"))).toBe(
      true,
    );
  });

  test("is pure and does not mutate the manifest", () => {
    const manifest = validManifest();
    const snapshot = JSON.stringify(manifest);
    verifyBenchmarkManifest(manifest);
    expect(JSON.stringify(manifest)).toBe(snapshot);
  });
});

describe("leak detection", () => {
  test("a clean manifest contains zero leaks", () => {
    const manifest = validManifest();
    expect(scanManifestLeaks(canonicalJson(manifest))).toEqual([]);
    expect(scanManifestLeaks(JSON.stringify(manifest))).toEqual([]);
  });

  test("detects private URLs, IPv4 literals, tokens, API keys, and local paths", () => {
    const cases: Array<{ text: string; kind: ManifestLeakKind }> = [
      { text: "http://localhost:8080/v1", kind: "private_url" },
      { text: "cortex://localhost/private", kind: "private_url" },
      { text: "cortex://cortex-db/record", kind: "private_url" },
      { text: "https://cortex-db:9000/api", kind: "private_url" },
      { text: "https://cortex.internal/health", kind: "private_url" },
      { text: "https://worker.local/status", kind: "private_url" },
      { text: "https://192.168.1.25/v1", kind: "private_url" },
      { text: "10.0.0.5", kind: "ipv4" },
      { text: "8.8.8.8", kind: "ipv4" },
      { text: "Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig", kind: "bearer_token" },
      { text: "sk-live-1234567890abcdef", kind: "api_key" },
      { text: "ctx_abcdef123456", kind: "api_key" },
      { text: "/home/alice/coding/cortex/data.json", kind: "private_path" },
    ];
    for (const entry of cases) {
      const leaks = scanManifestLeaks(entry.text);
      expect(
        leaks.some((leak) => leak.kind === entry.kind),
        `expected ${entry.kind} for ${entry.text}, got ${JSON.stringify(leaks)}`,
      ).toBe(true);
    }

    expect(scanManifestLeaks("https://github.com/beir-cellar/beir")).toEqual(
      [],
    );
    expect(scanManifestLeaks("https://example.org/datasets/scifact")).toEqual(
      [],
    );
  });

  test("verifyBenchmarkManifest rejects a manifest carrying leaks", () => {
    const leaky = validManifest({
      models: {
        ...baseInput().models,
        readerModel: { model: "sk-live-1234567890abcdef" },
      },
    });
    const result = verifyBenchmarkManifest(leaky);
    expect(result.ok).toBe(false);
    expect(
      result.errors.some(
        (e) => e.includes("leak detected (api_key)") && e.includes("sk-"),
      ),
    ).toBe(true);

    const pathLeak = validManifest({
      datasets: [
        {
          ...baseInput().datasets[0]!,
          upstreamRef: "/home/alice/data/scifact",
        },
      ],
    });
    const pathResult = verifyBenchmarkManifest(pathLeak);
    expect(pathResult.ok).toBe(false);
    expect(
      pathResult.errors.some((e) => e.includes("leak detected (private_path)")),
    ).toBe(true);
  });
});

describe("round-trip serialization", () => {
  test("JSON round-trip preserves digest, canonical form, and offline verification", () => {
    const manifest = validManifest();
    const serialized = JSON.stringify(manifest);
    const parsed = JSON.parse(serialized) as BenchmarkManifest;

    expect(parsed).toEqual(manifest);
    expect(computeManifestDigest(parsed)).toBe(manifest.manifestSha256);
    expect(canonicalJson(parsed)).toBe(canonicalJson(manifest));
    expect(verifyBenchmarkManifest(parsed).ok).toBe(true);
    expect(renderManifestMarkdown(parsed)).toContain(manifest.manifestSha256);
  });
});

describe("renderManifestMarkdown", () => {
  test("always separates external benchmarks from cortex-authored evaluations", () => {
    const manifest = validManifest();
    const md = renderManifestMarkdown(manifest);
    const externalStart = md.indexOf("## External Benchmarks");
    const authoredStart = md.indexOf("## Cortex-Authored Evaluations");
    expect(externalStart).toBeGreaterThan(-1);
    expect(authoredStart).toBeGreaterThan(externalStart);

    const externalSection = md.slice(externalStart, authoredStart);
    const authoredSection = md.slice(authoredStart);
    expect(externalSection).toContain("scifact-ndcg10");
    expect(externalSection).not.toContain("tier-ladder-5core");
    expect(authoredSection).toContain("tier-ladder-5core");
    expect(authoredSection).not.toContain("scifact-ndcg10");
  });

  test("prints commit, date, models, flags, seeds, provider errors, status, and paired counts", () => {
    const manifest = validManifest();
    const md = renderManifestMarkdown(manifest);
    expect(md).toContain(manifest.gitCommit);
    expect(md).toContain(manifest.executedAt);
    expect(md).toContain("bge-small-en-v1.5");
    expect(md).toContain("bge-reranker-v2-m3");
    expect(md).toContain("gpt-4o-mini");
    expect(md).toContain("queryPrefix");
    expect(md).toContain("bootstrapSeed");
    expect(md).toContain("2000");
    expect(md).toContain("**Provider errors:** 0");
    expect(md).toContain("**Status:** complete");
    expect(md).toContain(
      "| scifact-ndcg10 | 300 | ndcg_cut.10 | 0.7123 | [0.66, 0.76] | 150 | 120 | 30 | complete | — |",
    );
    expect(md).not.toContain("Known Limitations / Incomplete Suites");
  });

  test("prints a Known Limitations / Incomplete Suites callout for failed, skipped, or low-sample suites", () => {
    const suites: SuiteResultReceipt[] = [
      {
        id: "failed-external",
        origin: "external",
        n: 50,
        primaryMetric: "ndcg",
        score: 0.4,
        status: "failed",
      },
      {
        id: "skipped-authored",
        origin: "cortex_authored",
        n: 40,
        primaryMetric: "pass_rate",
        score: 0,
        status: "skipped",
      },
      {
        id: "tiny-authored",
        origin: "cortex_authored",
        n: 12,
        primaryMetric: "pass_rate",
        score: 1,
        status: "complete",
      },
    ];
    const manifest = validManifest({ suites });
    const md = renderManifestMarkdown(manifest);
    expect(md).toContain("Known Limitations / Incomplete Suites");
    expect(md).toContain("failed-external");
    expect(md).toContain("status `failed`");
    expect(md).toContain("skipped-authored");
    expect(md).toContain("status `skipped`");
    expect(md).toContain("tiny-authored");
    expect(md).toContain("low sample warning (n=12 < 30)");
  });

  test("renders both sections even when one origin has no suites", () => {
    const manifest = validManifest({ suites: [baseInput().suites[0]!] });
    const md = renderManifestMarkdown(manifest);
    expect(md).toContain("## External Benchmarks");
    expect(md).toContain("## Cortex-Authored Evaluations");
    const authoredStart = md.indexOf("## Cortex-Authored Evaluations");
    const authoredSection = md.slice(authoredStart);
    expect(authoredSection).toContain("| _None_ |");
  });
});
