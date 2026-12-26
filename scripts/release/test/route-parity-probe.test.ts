/**
 * Hermetic tests for the installed route parity probe (Spec 24 §3.1).
 *
 * The full probe pipeline runs against an in-memory driver so no subprocess,
 * socket or real user store is touched. Each required diagnostic has a
 * discriminating mutant: positive parity, divergent working-directory stores,
 * literal `private` vs `scope:private` drift, silent rerank no-op and
 * content-free report validation.
 */

import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

import {
  ROUTE_PARITY_PROBE_SCHEMA,
  compareSurfaceTargets,
  detectRerankInactive,
  detectScopeSpellingDrift,
  runRouteParityProbe,
  sanitizedProbeEnv,
  validateContentFreeReport,
  type ProbeDriver,
  type ProbeDriverOpenSpec,
  type ProbeRecallRequest,
  type ProbeRecallResult,
  type ProbeRecordRequest,
  type ProbeRecordResult,
  type ProbeReport,
  type ProbeSession,
  type SurfaceTarget,
} from "../route-parity-probe.ts";

const EMBEDDER = "cortex-ngram-hash-v2@256";
const RERANKER = "rerank:cpu-local";

interface MemoryDriverOptions {
  /** Where standalone MCP's default `./cortex.db` resolves. Default: cwd. */
  standaloneDefaultStore?: "cwd" | "home";
  /** Simulate `packages/mcp/src/cli.ts` ignoring CORTEX_RERANK. Default: true. */
  standaloneDropsReranker?: boolean;
  /** Simulate canonicalizing the literal `private` process scope. Default: false. */
  canonicalizeStandaloneAlias?: boolean;
  embedderId?: string;
  rerankerId?: string;
}

class MemoryDriver implements ProbeDriver {
  private readonly stores = new Map<string, Map<string, Set<string>>>();
  private readonly scopes = new Map<string, Set<string>>();
  private readonly options: MemoryDriverOptions;

  constructor(options: MemoryDriverOptions = {}) {
    this.options = options;
  }

  private scopesFor(dbPath: string): Set<string> {
    let scopes = this.scopes.get(dbPath);
    if (!scopes) {
      scopes = new Set(["scope:private"]);
      this.scopes.set(dbPath, scopes);
    }
    return scopes;
  }

  private resolveDbPath(spec: ProbeDriverOpenSpec): string {
    if (spec.dbPath) return resolve(spec.dbPath);
    if (spec.surface === "standalone-mcp" && this.options.standaloneDefaultStore !== "home") {
      return resolve(spec.cwdPath, "cortex.db");
    }
    return resolve(spec.home, ".cortex", "cortex.db");
  }

  async open(spec: ProbeDriverOpenSpec): Promise<ProbeSession> {
    const dbPath = this.resolveDbPath(spec);
    const scopes = this.scopesFor(dbPath);
    if (
      spec.surface === "standalone-mcp" &&
      spec.scopeId === "private" &&
      this.options.canonicalizeStandaloneAlias !== true
    ) {
      scopes.add("private");
    }
    const rerankerActive =
      spec.rerankConfigured &&
      !(spec.surface === "standalone-mcp" && this.options.standaloneDropsReranker !== false);
    const session: ProbeSession = {
      target: async (): Promise<SurfaceTarget> => ({
        scenario: spec.scenario,
        surface: spec.surface,
        cwd: spec.cwd,
        cwdPath: spec.cwdPath,
        resolvedDbPath: dbPath,
        dbPathSource: spec.dbPath ? "configured" : "observed",
        scopeIds: [...scopes].sort(),
        embedderId: this.options.embedderId ?? EMBEDDER,
        rerankerId: rerankerActive ? (this.options.rerankerId ?? RERANKER) : null,
        rerankConfigured: spec.rerankConfigured,
      }),
      record: async (request: ProbeRecordRequest): Promise<ProbeRecordResult> => {
        let scopeId = request.scopeId;
        if (
          spec.surface === "standalone-mcp" &&
          scopeId === "private" &&
          this.options.canonicalizeStandaloneAlias === true
        ) {
          scopeId = "scope:private";
        }
        if (!scopes.has(scopeId)) {
          return {
            ok: false,
            resolvedDbPath: dbPath,
            scopeIdsObserved: [],
            error: `scope_unknown:${scopeId}`,
          };
        }
        let byScope = this.stores.get(dbPath);
        if (!byScope) {
          byScope = new Map();
          this.stores.set(dbPath, byScope);
        }
        let tokens = byScope.get(scopeId);
        if (!tokens) {
          tokens = new Set();
          byScope.set(scopeId, tokens);
        }
        tokens.add(request.token);
        return { ok: true, resolvedDbPath: dbPath, scopeIdsObserved: [scopeId] };
      },
      recall: async (request: ProbeRecallRequest): Promise<ProbeRecallResult> => {
        const resolvedScope =
          spec.surface === "standalone-mcp" &&
          request.scopeId === "private" &&
          this.options.canonicalizeStandaloneAlias === true
            ? "scope:private"
            : request.scopeId;
        const tokens = this.stores.get(dbPath)?.get(resolvedScope) ?? new Set<string>();
        const found = tokens.has(request.token);
        const reranked = request.requestedRerank && rerankerActive && found;
        return {
          resolvedDbPath: dbPath,
          status: found ? "ok" : "nothing_known",
          itemCount: found ? 1 : 0,
          tokenPresent: found,
          reranked,
          rerankMs: reranked ? 1.25 : 0,
          fusedCandidates: found ? 1 : 0,
          abstained: !found,
          elapsedMs: 0.5,
          embedderId: this.options.embedderId ?? EMBEDDER,
          scopeIdsObserved: [resolvedScope],
          calibratedThresholdSent:
            request.mode === "calibrated" && spec.surface !== "standalone-mcp",
        };
      },
    };
    return session;
  }
}

function target(overrides: Partial<SurfaceTarget> = {}): SurfaceTarget {
  return {
    scenario: "positive",
    surface: "cli",
    cwd: "a",
    cwdPath: "/tmp/route-parity/projects/alpha",
    resolvedDbPath: "/tmp/route-parity/shared-data/cortex.db",
    dbPathSource: "observed",
    scopeIds: ["scope:private"],
    embedderId: EMBEDDER,
    rerankerId: RERANKER,
    rerankConfigured: true,
    ...overrides,
  };
}

function allSurfaceTargets(): SurfaceTarget[] {
  const surfaces = [
    "cli",
    "daemon-http",
    "daemon-mcp",
    "standalone-mcp",
    "embedded",
  ] as const;
  return surfaces.map((surface, index) =>
    target({ surface, cwd: index % 2 === 0 ? "a" : "b" }),
  );
}

function diagnosticCodes(report: ProbeReport): string[] {
  return report.diagnostics.map((diagnostic) => diagnostic.code);
}

describe("route parity probe isolation", () => {
  test("sanitized env drops ambient CORTEX configuration and keeps the allowlist", () => {
    const previous = process.env.CORTEX_URL;
    process.env.CORTEX_URL = "http://127.0.0.1:9999";
    try {
      const env = sanitizedProbeEnv({
        home: "/tmp/h",
        tmpDir: "/tmp/t",
        path: "/bin",
        overrides: { CORTEX_RERANK: "cpu" },
      });
      expect(env).toEqual({
        HOME: "/tmp/h",
        TMPDIR: "/tmp/t",
        PATH: "/bin",
        LANG: "C.UTF-8",
        TZ: "UTC",
        NO_COLOR: "1",
        CORTEX_RERANK: "cpu",
      });
      expect(env.CORTEX_URL).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.CORTEX_URL;
      else process.env.CORTEX_URL = previous;
    }
  });
});

describe("compareSurfaceTargets", () => {
  test("positive parity reports identical store, scope, embedder and reranker", () => {
    const comparison = compareSurfaceTargets(allSurfaceTargets(), {
      expectedDbPath: "/tmp/route-parity/shared-data/cortex.db",
      expectedScopeId: "scope:private",
    });
    expect(comparison.storeDivergent).toBe(false);
    expect(comparison.divergentCwds).toBe(false);
    expect(comparison.expectedStoreMismatch).toBe(false);
    expect(comparison.scopeSpellingDrift).toBe(false);
    expect(comparison.embedderMismatch).toBe(false);
    expect(comparison.rerankerMismatch).toBe(false);
    expect(comparison.diagnostics).toEqual([]);
  });

  test("detects divergent working-directory stores for the same surface", () => {
    const targets = [
      target({ surface: "standalone-mcp", cwd: "a", resolvedDbPath: "/tmp/a/cortex.db" }),
      target({ surface: "standalone-mcp", cwd: "b", resolvedDbPath: "/tmp/b/cortex.db" }),
    ];
    const comparison = compareSurfaceTargets(targets);
    expect(comparison.storeDivergent).toBe(true);
    expect(comparison.divergentCwds).toBe(true);
    expect(comparison.diagnostics.map((d) => d.code)).toContain("store_divergence");
    expect(comparison.diagnostics.map((d) => d.code)).toContain("cwd_store_divergence");
  });

  test("detects literal private vs canonical scope:private drift", () => {
    expect(detectScopeSpellingDrift(["scope:private"]).detected).toBe(false);
    const drift = detectScopeSpellingDrift(["scope:private", "private"]);
    expect(drift.detected).toBe(true);
    expect(drift.literalPrivate).toEqual(["private"]);
    expect(drift.canonicalPrivate).toEqual(["scope:private"]);

    const comparison = compareSurfaceTargets([
      target({ surface: "cli", scopeIds: ["scope:private"] }),
      target({ surface: "standalone-mcp", scopeIds: ["scope:private", "private"] }),
    ]);
    expect(comparison.scopeSpellingDrift).toBe(true);
    expect(comparison.diagnostics.map((d) => d.code)).toContain("scope_spelling_drift");
  });

  test("detects a silent rerank no-op when configured and requested", () => {
    const observations = [
      {
        scenario: "positive" as const,
        surface: "standalone-mcp" as const,
        cwd: "a" as const,
        mode: "calibrated" as const,
        resolvedDbPath: "/tmp/a/cortex.db",
        scopeIdsObserved: ["scope:private"],
        embedderId: EMBEDDER,
        rerankerId: null,
        rerankConfigured: true,
        requestedRerank: true,
        calibratedThresholdRequested: 0.02,
        calibratedThresholdSent: false,
        status: "ok",
        itemCount: 1,
        tokenPresent: true,
        stats: {
          reranked: false,
          rerankMs: 0,
          fusedCandidates: 1,
          abstained: false,
          elapsedMs: 1,
        },
      },
    ];
    const result = detectRerankInactive(observations, { configuredReranker: true });
    expect(result.detected).toBe(true);
    expect(result.inactive).toHaveLength(1);
    expect(result.inactive[0]?.surface).toBe("standalone-mcp");

    const comparison = compareSurfaceTargets(
      [target({ surface: "standalone-mcp" })],
      { recalls: observations, configuredReranker: true },
    );
    expect(comparison.rerankInactive.detected).toBe(true);
    expect(comparison.diagnostics.map((d) => d.code)).toContain("rerank_inactive");
  });
});

describe("runRouteParityProbe (hermetic memory driver)", () => {
  test("positive parity: explicit shared store and scope are visible across every surface", async () => {
    const report = await runRouteParityProbe({
      driver: new MemoryDriver({
        standaloneDefaultStore: "home",
        standaloneDropsReranker: false,
        canonicalizeStandaloneAlias: true,
      }),
      token: "syntheticprobe",
      probeId: "probe-positive",
    });
    expect(report.schema).toBe(ROUTE_PARITY_PROBE_SCHEMA);
    expect(report.contentFree).toBe(true);
    expect(report.measurementValid).toBe(true);
    expect(report.controls.positive.pass).toBe(true);
    expect(report.ok).toBe(true);
    expect(report.targets.filter((t) => t.scenario === "positive")).toHaveLength(10);
    expect(report.controls.positive.comparison.storeDivergent).toBe(false);
    expect(report.controls.positive.comparison.scopeSpellingDrift).toBe(false);
    expect(report.controls.positive.comparison.embedderMismatch).toBe(false);
    expect(report.controls.positive.comparison.rerankerMismatch).toBe(false);
    expect(report.controls.negative.storeDivergence.detected).toBe(false);
    expect(report.controls.negative.rerankInactive.detected).toBe(false);
    expect(report.controls.negative.scopeSpellingDrift.detected).toBe(false);
    const positivePairs = report.visibility.filter((p) => p.scenario === "positive");
    expect(positivePairs.length).toBeGreaterThan(0);
    expect(positivePairs.every((pair) => pair.visible)).toBe(true);
    const calibrated = report.recall.filter(
      (item) => item.scenario === "positive" && item.mode === "calibrated",
    );
    expect(calibrated).toHaveLength(10);
    expect(calibrated.every((item) => item.tokenPresent && item.status === "ok")).toBe(true);
    expect(calibrated.every((item) => item.stats.reranked === true)).toBe(true);
  });

  test("divergent-cwd detection: default standalone MCP from two cwds targets different stores", async () => {
    const report = await runRouteParityProbe({
      driver: new MemoryDriver({ standaloneDropsReranker: false }),
      token: "syntheticprobe",
      probeId: "probe-divergent",
    });
    expect(report.controls.negative.storeDivergence.detected).toBe(true);
    expect(report.controls.negative.storeDivergence.comparison.storeDivergent).toBe(true);
    expect(report.controls.negative.storeDivergence.comparison.divergentCwds).toBe(true);
    expect(diagnosticCodes(report)).toContain("store_divergence");
    expect(diagnosticCodes(report)).toContain("cwd_store_divergence");
    const defaultPairs = report.controls.negative.storeDivergence.visibility;
    expect(defaultPairs.some((pair) => !pair.visible)).toBe(true);
    // The positive explicit-store control still passes.
    expect(report.controls.positive.pass).toBe(true);
    expect(report.ok).toBe(true);
  });

  test("scope-spelling drift detection: literal private and scope:private are distinct", async () => {
    const report = await runRouteParityProbe({
      driver: new MemoryDriver({ standaloneDropsReranker: false }),
      token: "syntheticprobe",
      probeId: "probe-scope-drift",
    });
    const drift = report.controls.negative.scopeSpellingDrift;
    expect(drift.detected).toBe(true);
    expect(drift.literalPrivatePresent).toBe(true);
    expect(drift.canonicalPrivatePresent).toBe(true);
    expect(drift.visibleLiteral).toBe(true);
    expect(drift.visibleCanonical).toBe(false);
    expect(diagnosticCodes(report)).toContain("scope_spelling_drift");
    // Disabling the alias-creation mutant removes the drift.
    const canonical = await runRouteParityProbe({
      driver: new MemoryDriver({
        standaloneDropsReranker: false,
        canonicalizeStandaloneAlias: true,
      }),
      token: "syntheticprobe",
      probeId: "probe-scope-canonical",
    });
    expect(canonical.controls.negative.scopeSpellingDrift.detected).toBe(false);
  });

  test("rerank-inactive detection: configured reranker with stats.reranked false is flagged", async () => {
    const report = await runRouteParityProbe({
      driver: new MemoryDriver({ standaloneDropsReranker: true }),
      token: "syntheticprobe",
      probeId: "probe-rerank",
    });
    const rerank = report.controls.negative.rerankInactive;
    expect(rerank.detected).toBe(true);
    expect(rerank.configured).toBe(true);
    expect(rerank.inactive.some((item) => item.surface === "standalone-mcp")).toBe(true);
    expect(diagnosticCodes(report)).toContain("rerank_inactive");
    const active = await runRouteParityProbe({
      driver: new MemoryDriver({ standaloneDropsReranker: false }),
      token: "syntheticprobe",
      probeId: "probe-rerank-active",
    });
    expect(active.controls.negative.rerankInactive.detected).toBe(false);
  });

  test("content-free report: no synthetic token, query, PEM or secret field appears", async () => {
    const report = await runRouteParityProbe({
      driver: new MemoryDriver({ standaloneDropsReranker: false }),
      token: "syntheticprobe",
      probeId: "probe-content-free",
      envOverrides: { CORTEX_API_KEY: "sk-supersecretvalue" },
    });
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain("syntheticprobe");
    expect(serialized).not.toContain("sk-supersecretvalue");
    expect(serialized).not.toContain("BEGIN PRIVATE KEY");
    expect(report.contentFree).toBe(true);
    expect(report.measurementValid).toBe(true);
    expect(report.contentFreeValidation).toEqual({ pass: true, violations: [] });
    expect(validateContentFreeReport(report, ["syntheticprobe", "sk-supersecretvalue"])).toEqual({
      pass: true,
      violations: [],
    });
    // Forbidden raw text, PEM key material and secret-named fields are rejected.
    const leaky = {
      ...report,
      leak: "syntheticprobe",
      secret: "-----BEGIN PRIVATE KEY-----\nSECRET\n-----END PRIVATE KEY-----",
      apiKey: "sk-1234567890",
    };
    const invalid = validateContentFreeReport(leaky, ["syntheticprobe", "sk-supersecretvalue"]);
    expect(invalid.pass).toBe(false);
    expect(invalid.violations).toContain("forbidden_text_present");
    expect(invalid.violations).toContain("private_key_pem");
    expect(invalid.violations).toContain("secret_field");
  });

  test("disposable root is removed after the probe unless keepTemp is set", async () => {
    const report = await runRouteParityProbe({
      driver: new MemoryDriver({ standaloneDropsReranker: false }),
      token: "syntheticprobe",
      probeId: "probe-cleanup",
    });
    expect(report.isolated.zeroRealUserDb).toBe(true);
    expect(report.isolated.allowlistedEnv).toBe(true);
    expect(existsSync(report.isolated.root)).toBe(false);
  });
});
