import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  P110_PRODUCT_FREEZE_SCHEMA,
  P110_QUALIFICATION_SCHEMA,
  P110_QUALIFY_ARTIFACT_SCHEMA,
  P110_QUALIFY_COMPOSITION_SCHEMA,
  buildP110QualifyArtifact,
  canonicalP110QualifyJson,
  emitP110QualificationArtifact,
  productFreeze,
  verifyP110QualificationArtifact,
  verifyProductFreezeGuard,
  verifyProductFreezePaths,
  type P110ProductFreezeGuard,
  type P110QualificationComposition,
  type P110QualificationReport,
} from "../src/p110-qualify.ts";
import { sha256Hex } from "../src/p110-handoff.ts";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const sha = (value: string): string => createHash("sha256").update(value).digest("hex");

function makeGuard(): P110ProductFreezeGuard {
  const digest = sha("protected-tree");
  return {
    schema: P110_PRODUCT_FREEZE_SCHEMA,
    allowedWriteRoots: ["/tmp/opencode"],
    writesOnlyUnder: "/tmp/opencode",
    protectedTreeDigestsBefore: { "/protected/root": digest },
    protectedTreeDigestsAfter: { "/protected/root": digest },
    protectedTreesUnmodified: true,
    emittedArtifactPaths: [],
    violations: [],
  };
}

function makeComposition(guard: P110ProductFreezeGuard): P110QualificationComposition {
  const body = {
    schema: P110_QUALIFY_COMPOSITION_SCHEMA,
    trackEntries: [],
    waveEntries: [],
    p98Accepted: true,
    handoffLedgerVerified: true,
    allRequiredTracksAccepted: true,
    allWaveVerifiersVerified: true,
    generalPromotionBlocked: true as const,
    unmeasuredTrackIds: [],
    errors: [],
  };
  return { ...body, compositionDigest: sha256Hex(canonicalP110QualifyJson(body)) };
}

function makeReport(): P110QualificationReport {
  const guard = makeGuard();
  const composition = makeComposition(guard);
  return {
    schema: P110_QUALIFICATION_SCHEMA,
    ok: true,
    frozenTreeDigest: "a".repeat(64),
    integrityPassed: true,
    localEngineeringHandoffReady: true,
    releaseFreeLocalHandoff: true,
    canonicalPromotionEligible: false,
    generalPromotionEligible: false,
    acceptedTracks: [],
    rejectedTracks: [],
    unmeasuredTracks: [],
    ledger: {
      schema: "cortex/p110-handoff@1",
      ok: true,
      frozenTreeDigest: "a".repeat(64),
      localHandoffQualified: true,
      generalPromotionQualified: false,
      localHandoff: { ready: true, acceptedTracks: [], requiredLocalTracks: [], errors: [] },
      generalPromotion: { eligible: false, claimed: false, claimRejected: false, missingInputs: [], blockers: [], errors: [] },
      acceptedTracks: [],
      rejectedTracks: [],
      unmeasuredTracks: [],
      observations: [],
      evidenceBindings: [],
      errors: [],
    },
    checks: {},
    evidenceBindings: [],
    errors: [],
    composition,
    productFreeze: guard,
  };
}

describe("p115-24 qualification closure canonical artifact emission and product freeze", () => {
  test("emits byte-identical canonical qualify.json across repeated runs and verifies post-emission SHA-256 parity", () => {
    const report = makeReport();
    const artifact = buildP110QualifyArtifact(report);
    expect(artifact.schema).toBe(P110_QUALIFY_ARTIFACT_SCHEMA);
    expect(artifact.artifactSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(artifact.qualificationSha256).toBe(sha256Hex(canonicalP110QualifyJson(report)));

    const base = mkdtempSync(join(tmpdir(), "p115-24-qualify-"));
    roots.push(base);
    const outA = join(base, "run-a", "qualify.json");
    const outB = join(base, "run-b", "qualify.json");
    const first = emitP110QualificationArtifact(artifact, outA, { allowedWriteRoots: [base] });
    const second = emitP110QualificationArtifact(artifact, outB, { allowedWriteRoots: [base] });
    expect(first.verified).toBe(true);
    expect(first.errors).toEqual([]);
    expect(second.verified).toBe(true);
    expect(first.bytes).toBe(second.bytes);
    expect(first.bytes.endsWith("\n")).toBe(true);
    expect(first.artifactSha256).toBe(second.artifactSha256);
    expect(first.reportSha256).toBe(second.reportSha256);
    expect(first.fileSha256).toBe(second.fileSha256);
    expect(sha256Hex(readFileSync(outA))).toBe(first.fileSha256);
    expect(readFileSync(outA, "utf8")).toBe(first.bytes);

    const verified = verifyP110QualificationArtifact(first.bytes);
    expect(verified.ok).toBe(true);
    expect(verified.errors).toEqual([]);
    expect(verified.artifactSha256).toBe(first.artifactSha256);

    const mutated = first.bytes.replace(artifact.artifactSha256, "0".repeat(64));
    const mutatedCheck = verifyP110QualificationArtifact(mutated);
    expect(mutatedCheck.ok).toBe(false);
    expect(mutatedCheck.errors.join(" ")).toMatch(/artifactSha256|canonical|fileSha256/i);

    const nonCanonical = first.bytes.replace('{"', '{\n"');
    expect(verifyP110QualificationArtifact(nonCanonical).ok).toBe(false);

    expect(emitP110QualificationArtifact(artifact, "/protected/root/qualify.json", {
      allowedWriteRoots: [base],
      protectedRoots: ["/protected/root"],
    }).verified).toBe(false);
  });

  test("productFreeze verifier rejects changed paths outside evals/reproduce and modified protected trees", () => {
    expect(verifyProductFreezePaths(["evals/reproduce/src/p110-qualify.ts", "evals/reproduce/test/p115-24-qualify-hardening.test.ts"]).ok).toBe(true);
    const outside = verifyProductFreezePaths(["evals/reproduce/src/p110-qualify.ts", "packages/core/src/index.ts"]);
    expect(outside.ok).toBe(false);
    expect(outside.errors.join(" ")).toMatch(/outside evals\/reproduce/i);

    const traversal = verifyProductFreezePaths(["evals/reproduce/../packages/core/src/index.ts"]);
    expect(traversal.ok).toBe(false);
    expect(traversal.errors.join(" ")).toMatch(/traversal|outside evals\/reproduce/i);
    expect(verifyProductFreezePaths(["/packages/core/src/index.ts"]).ok).toBe(false);
    expect(verifyProductFreezePaths(["evals/reproduce/src/a.ts\0.ts"]).ok).toBe(false);
    expect(verifyProductFreezePaths(["evals/reproduce/src/p110-qualify.ts"]).ok).toBe(true);

    const guard = makeGuard();
    expect(productFreeze.verifyGuard(guard).ok).toBe(true);
    const changed = {
      ...guard,
      protectedTreeDigestsAfter: { "/protected/root": sha("drifted") },
      protectedTreesUnmodified: false,
    };
    const drifted = verifyProductFreezeGuard(changed);
    expect(drifted.ok).toBe(false);
    expect(drifted.protectedTreesUnmodified).toBe(false);
    expect(drifted.errors.join(" ")).toMatch(/changed before\/after|unmodified/i);

    const violated = verifyProductFreezeGuard({ ...guard, violations: ["wrote /home/clippy/coding/cortex-app/packages/core/src/index.ts"] });
    expect(violated.ok).toBe(false);
    expect(violated.errors.join(" ")).toMatch(/productFreeze violation/i);

    const changedPathCheck = verifyProductFreezeGuard(guard, { changedPaths: ["packages/core/src/index.ts"] });
    expect(changedPathCheck.ok).toBe(false);
    expect(changedPathCheck.errors.join(" ")).toMatch(/outside evals\/reproduce/i);

    const artifact = buildP110QualifyArtifact(makeReport());
    const verified = verifyP110QualificationArtifact(artifact, {
      changedPaths: ["packages/core/src/index.ts"],
    });
    expect(verified.ok).toBe(false);
    expect(verified.errors.join(" ")).toMatch(/outside evals\/reproduce/i);
  });
});
