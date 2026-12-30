import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  P110_AUTHORED_PATH,
  P110_CONFORMANCE_RECEIPT_PATH,
  P110_EXPANDED_CORPUS_PATH,
  P110_GUIDE_PATH,
  P110_LIVE_RECEIPT_PATH,
  P110_MANIFEST_PATH,
  P110_OPENAPI_PATH,
  P110_PACKAGE_PATH,
  P110_RECONCILIATION_RECEIPT_PATH,
  P110_ROOT_SKILL_PATH,
  P110_SKILL_PATH,
  P110_TIER_RECEIPT_PATH,
  P110_V1_RECEIPT_PATH,
  auditPublicClaims,
  scanPublicClaimPolicyText,
  validateScaleFitClaim,
  verifyPublicClaims,
  type P110PublicClaimSources,
} from "../src/p110-public-claims.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const readText = (rel: string): string => readFileSync(join(REPO_ROOT, rel), "utf8");
const readJson = (rel: string): unknown => JSON.parse(readText(rel)) as unknown;

function cleanSources(overrides: Partial<P110PublicClaimSources> = {}): P110PublicClaimSources {
  return {
    guide: readText(P110_GUIDE_PATH),
    authored: readText(P110_AUTHORED_PATH),
    openapiYaml: readText(P110_OPENAPI_PATH),
    manifestJson: readJson(P110_MANIFEST_PATH),
    packageJson: readJson(P110_PACKAGE_PATH),
    cortexSkill: readText(P110_SKILL_PATH),
    rootSkill: readText(P110_ROOT_SKILL_PATH),
    tierReceipt: readJson(P110_TIER_RECEIPT_PATH),
    reconciliationReceipt: readJson(P110_RECONCILIATION_RECEIPT_PATH),
    liveReceipt: readJson(P110_LIVE_RECEIPT_PATH),
    conformanceReceipt: readJson(P110_CONFORMANCE_RECEIPT_PATH),
    v1Receipt: readJson(P110_V1_RECEIPT_PATH),
    expandedCorpusSource: readText(P110_EXPANDED_CORPUS_PATH),
    readme: readText("README.md"),
    operations: readText("apps/docs/pages/benchmarks/operations.mdx"),
    ...overrides,
  };
}

describe("p115-22 public claims unmeasured-track, jargon and fastPreviewOk/fitClaim policy", () => {
  test("clean repository claims pass all policy gates", () => {
    const result = verifyPublicClaims(REPO_ROOT);
    expect(result.ok).toBe(true);
    expect(result.passed).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.policy.passed).toBe(true);
    expect(result.policy.unmeasuredFindings).toBe(0);
    expect(result.policy.jargonFindings).toBe(0);
    expect(result.policy.fastPreviewFindings).toBe(0);
  });

  test("rejects unmeasured claims for compiled Rust, Docker runtime, external datasets, live LLM and stress hardware", () => {
    const rust = scanPublicClaimPolicyText("We ship a compiled Rust cortexd binary.", "README.md");
    expect(rust.unmeasured.some((entry) => entry.trackId === "rust_native_uncompiled")).toBe(true);
    const qualifiedRust = scanPublicClaimPolicyText(
      "Native Rust cortexd is uncompiled and source-reviewed only.",
      "README.md",
    );
    expect(qualifiedRust.unmeasured.some((entry) => entry.trackId === "rust_native_uncompiled")).toBe(false);

    const docker = scanPublicClaimPolicyText("Docker builds and passes the smoke healthcheck on this host.", "README.md");
    expect(docker.unmeasured.some((entry) => entry.trackId === "docker_unclaimed")).toBe(true);
    const qualifiedDocker = scanPublicClaimPolicyText(
      "Docker runtime is unclaimed and no Docker container image was built.",
      "README.md",
    );
    expect(qualifiedDocker.unmeasured.some((entry) => entry.trackId === "docker_unclaimed")).toBe(false);

    const external = scanPublicClaimPolicyText(
      "LongMemEval-S dataset was measured with official scores and reported results.",
      "README.md",
    );
    expect(external.unmeasured.some((entry) => entry.trackId === "external_dataset_longmemeval")).toBe(true);
    const live = scanPublicClaimPolicyText("The live LLM judge benchmark dominates.", "README.md");
    expect(live.unmeasured.length).toBeGreaterThan(0);
    const stress = scanPublicClaimPolicyText("Our 30-minute 1 event/s soak at 352k records completed.", "README.md");
    expect(stress.unmeasured.some((entry) => entry.trackId === "full_30min_60k_352k_stress")).toBe(true);
  });

  test("rejects internal Wave/Spec jargon except the OpenAPI legacy allowlist", () => {
    expect(scanPublicClaimPolicyText("Wave 115 shipped this feature.", "README.md").jargon.length).toBeGreaterThan(0);
    expect(scanPublicClaimPolicyText("Spec 42 requires it.", "README.md").jargon.length).toBeGreaterThan(0);
    expect(
      scanPublicClaimPolicyText("description: Wave 57 stamped ingress provenance.", P110_OPENAPI_PATH, {
        jargonAllowlist: ["Wave 57", "Wave P3"],
      }).jargon,
    ).toEqual([]);
    expect(
      scanPublicClaimPolicyText("description: Wave 57 stamped ingress provenance.", "README.md").jargon.length,
    ).toBeGreaterThan(0);
  });

  test("separates honest fastPreviewOk from a full-contract fitClaim", () => {
    const honest = validateScaleFitClaim({
      fitClaim: false,
      fastPreviewOk: true,
      fitReasons: ["paced_window_below_contract"],
    });
    expect(honest.ok).toBe(true);
    expect(honest.fastPreviewOnly).toBe(true);
    expect(honest.claimedFit).toBe(false);

    const full = validateScaleFitClaim({
      fitClaim: true,
      eventsCount: 1800,
      paceMs: 1000,
      pacedWindowMs: 1800000,
    });
    expect(full.ok).toBe(true);
    expect(full.claimedFit).toBe(true);

    const overlap = validateScaleFitClaim({
      fitClaim: true,
      fastPreviewOk: true,
      fitReasons: ["paced_window_below_contract"],
    });
    expect(overlap.ok).toBe(false);
    expect(overlap.errors.join(" ")).toMatch(/fitClaim|fastPreviewOk|paced_window_below_contract/i);

    const noProof = validateScaleFitClaim({ fitClaim: true, fastPreviewOk: false });
    expect(noProof.ok).toBe(false);
    expect(noProof.errors.join(" ")).toMatch(/window|fitClaim/i);

    const text = scanPublicClaimPolicyText("fastPreviewOk is presented as fitClaim true.", "README.md");
    expect(text.fastPreviewFit.length).toBeGreaterThan(0);
  });

  test("wires policy failures into auditPublicClaims with explicit error codes", () => {
    const rustAudit = auditPublicClaims(
      cleanSources({ readme: "We ship compiled Rust cortexd and claim full parity.\n" }),
    );
    expect(rustAudit.ok).toBe(false);
    expect(rustAudit.policy.unmeasuredFindings).toBeGreaterThan(0);
    expect(rustAudit.failedClaims.some((claim) => claim.errorCode === "unmeasured_claim")).toBe(true);

    const jargonAudit = auditPublicClaims(
      cleanSources({ readme: "Wave 115 hardened the qualification closure.\n" }),
    );
    expect(jargonAudit.ok).toBe(false);
    expect(jargonAudit.policy.jargonFindings).toBeGreaterThan(0);
    expect(jargonAudit.failedClaims.some((claim) => claim.errorCode === "internal_wave_jargon")).toBe(true);

    const fitAudit = auditPublicClaims(
      cleanSources({
        scaleClaims: [{ fitClaim: true, fastPreviewOk: true, fitReasons: ["paced_window_below_contract"] }],
      }),
    );
    expect(fitAudit.ok).toBe(false);
    expect(fitAudit.policy.fastPreviewFindings).toBeGreaterThan(0);
    expect(fitAudit.failedClaims.some((claim) => claim.errorCode === "fast_preview_fit_claim")).toBe(true);
  });
});
