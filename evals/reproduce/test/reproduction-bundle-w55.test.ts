/**
 * W55 §7 reproduction bundle, strict offline verification, external/OCR protocol
 * and cold offline rehearsal controls.
 *
 * Tests BOTH the original untouched W50 verifiers (`verifyBenchmarkManifest`,
 * `verifySubmissionDirectory`, `verifySubmissionObjects`) and the W55
 * `cortex/reproduction-bundle@1` verifier against independent positive and
 * negative cases. Zero network, zero provider calls, zero tracked-file writes.
 */

import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  OCR_FIXTURE_ID,
  OCR_VALUE_CORRECTIONS,
  OCR_VALUE_EXPECTED,
  OCR_VALUE_PAGES,
  applyOcrCorrections,
  scoreOcrValueFixture,
  type CandidateDocumentValue,
} from "../../doc-intelligence/test/ocr-value.fixture.ts";
import {
  buildReproductionBundle,
  buildReproductionSubmission,
  buildFixtureReproductionBundle,
  buildCanonicalReproductionBundle,
  buildOcrProtocolCheck,
  buildReproductionMatrix,
  computeReceiptSha256,
  computeReproductionBundleDigest,
  resealBundleResult,
  resignManifest,
  resignReproductionBundle,
  verifyReproductionBundle,
  verifyReproductionBundleFile,
  type BundleResult,
  type ReproductionBundle,
  type ReproductionBundleVerificationResult,
} from "../src/bundle-w55.ts";
import { verifyBenchmarkManifest } from "../../credibility/src/manifest.ts";
import {
  verifySubmissionDirectory,
  verifySubmissionObjects,
} from "../verify-submission.ts";
import { runColdOfflineRehearsal } from "../rehearse-cold-offline.ts";

const cleanups: Array<() => void> = [];
afterAll(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function errorCodes(result: ReproductionBundleVerificationResult): string[] {
  return result.errors.map((issue) => issue.code);
}

function hasIssue(
  result: ReproductionBundleVerificationResult,
  fragment: string,
): boolean {
  return result.errors.some(
    (issue) =>
      issue.code === fragment ||
      issue.code.includes(fragment) ||
      issue.message.includes(fragment),
  );
}

function writeBundleDir(
  bundle: ReproductionBundle,
  submission = buildReproductionSubmission(bundle.manifest),
): string {
  const dir = tempDir("cortex-w55-bundle-");
  writeFileSync(
    join(dir, "reproduction-bundle.json"),
    `${JSON.stringify(bundle, null, 2)}\n`,
  );
  writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(bundle.manifest, null, 2)}\n`);
  writeFileSync(join(dir, "submission.json"), `${JSON.stringify(submission, null, 2)}\n`);
  return dir;
}

function mutateManifest(
  bundle: ReproductionBundle,
  mutate: (manifest: ReproductionBundle["manifest"]) => void,
): ReproductionBundle {
  const next = clone(bundle);
  mutate(next.manifest);
  next.manifest = resignManifest(next.manifest);
  return resignReproductionBundle(next);
}

function exactAnswers(): CandidateDocumentValue[] {
  return OCR_VALUE_EXPECTED.map((expected) => ({
    id: expected.id,
    docId: expected.docId,
    subject: expected.subject,
    value: expected.value,
    unit: expected.unit,
    page: expected.page,
    quote: expected.quote,
  }));
}

/* --------------------------------------------------------- positive controls */

describe("W55 reproduction bundle — positive controls", () => {
  test("valid noncanonical authored/fixture bundle builds and verifies offline", () => {
    const bundle = buildFixtureReproductionBundle();
    const result = verifyReproductionBundle(bundle);

    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.summary?.canonicalEligible).toBe(false);
    expect(result.summary?.totalSuites).toBe(3);
    expect(result.summary?.externalSuites).toEqual([]);
    expect(result.summary?.authoredSuites).toEqual([
      "fixture.longmemeval_s_full",
      "fixture.beir_scifact_full",
      "ocr_value_protocol",
    ]);
    expect(result.summary?.fixtureRuns).toBe(3);
    expect(result.summary?.canonicalRuns).toBe(0);
    expect(result.summary?.ocrProtocolOk).toBe(true);
    expect(result.summary?.realOcrSamplesStatus).toBe("unavailable");
    expect(result.summary?.supportedRegistryEntries).toBe(2);
    expect(result.summary?.registryEntries).toBeGreaterThan(20);
    expect(result.summary?.prerequisites).toBeGreaterThanOrEqual(6);
    expect(result.manifestVerification?.ok).toBe(true);
    expect(result.manifestVerification?.canonicalEligible).toBe(false);

    expect(bundle.canonicalEligible).toBe(false);
    expect(bundle.manifest.flags.fixture).toBe(true);
    expect(bundle.manifest.status).toBe("degraded");
    expect(bundle.manifest.canonicalEligible).toBe(false);
    expect(bundle.separation.mixedOriginSuites).toEqual([]);
    expect(bundle.separation.fixtureSuites).toEqual([
      "fixture.longmemeval_s_full",
      "fixture.beir_scifact_full",
      "ocr_value_protocol",
    ]);
    expect(bundle.datasets.every((dataset) => dataset.usesFixtureFallback === false)).toBe(true);

    // All commands are exact bounded CLI lines.
    expect(bundle.commands.length).toBeGreaterThanOrEqual(6);
    for (const command of bundle.commands) {
      expect(command.command.startsWith("timeout ")).toBe(true);
      expect(command.timeoutSec).toBeGreaterThan(0);
      if (command.mode === "fixture") expect(command.canonicalEligible).toBe(false);
    }

    // Complete external registry status matrix + 4k/16k/48k slots + limits.
    const registryEntries = bundle.externalRegistry.entries;
    expect(registryEntries.some((entry) => entry.id === "longmemeval_s_full")).toBe(true);
    expect(registryEntries.some((entry) => entry.id === "beir_scifact_full")).toBe(true);
    expect(
      registryEntries.filter((entry) => entry.adapterStatus === "adapter_not_implemented")
        .length,
    ).toBe(registryEntries.length - 2);
    expect(
      bundle.externalRegistry.readerBudgetExperiments.map((slot) => slot.budgetTokens),
    ).toEqual([4000, 16000, 48000]);
    expect(
      bundle.externalRegistry.readerBudgetExperiments.every(
        (slot) => slot.productLimitRespected && !slot.raisedTransportCap,
      ),
    ).toBe(true);
    expect(bundle.productLimits.raisedTransportCapForTest).toBe(false);
    expect(bundle.productLimits.respectsSmallerProductLimits).toBe(true);

    // Original untouched verifiers accept the wrapped manifest/submission.
    const manifestResult = verifyBenchmarkManifest(bundle.manifest);
    expect(manifestResult.ok).toBe(true);
    expect(manifestResult.canonicalEligible).toBe(false);
    const submission = buildReproductionSubmission(bundle.manifest);
    const objectsResult = verifySubmissionObjects(submission, bundle.manifest);
    expect(objectsResult.ok).toBe(true);
    expect(objectsResult.errors).toEqual([]);
    const dir = writeBundleDir(bundle, submission);
    expect(verifyReproductionBundleFile(join(dir, "reproduction-bundle.json")).ok).toBe(true);
    const submissionResult = verifySubmissionDirectory(dir);
    expect(submissionResult.ok).toBe(true);
    expect(submissionResult.exitCode).toBe(0);

    // Matrix export carries offline checks, prerequisites and OCR status.
    const matrix = buildReproductionMatrix(bundle);
    expect(matrix.schema).toBe("cortex/reproduction-matrix@1");
    expect(Array.isArray(matrix.runnableOfflineChecks)).toBe(true);
    expect(Array.isArray(matrix.unavailableQualifications)).toBe(true);
    expect((matrix.unavailableQualifications as unknown[]).length).toBeGreaterThan(0);
  });

  test("valid external+authored canonical manifest structure keeps origins separate", () => {
    const bundle = buildCanonicalReproductionBundle();
    const result = verifyReproductionBundle(bundle);

    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.summary?.canonicalEligible).toBe(true);
    expect(result.summary?.totalSuites).toBe(2);
    expect(result.summary?.externalSuites).toEqual(["beir_scifact_full"]);
    expect(result.summary?.authoredSuites).toEqual(["ocr_value_protocol"]);
    expect(result.summary?.canonicalRuns).toBe(2);
    expect(result.summary?.fixtureRuns).toBe(0);
    expect(result.manifestVerification?.ok).toBe(true);
    expect(result.manifestVerification?.canonicalEligible).toBe(true);
    expect(result.manifestVerification?.externalSuites).toEqual(["beir_scifact_full"]);
    expect(result.manifestVerification?.authoredSuites).toEqual(["ocr_value_protocol"]);
    expect(bundle.separation.externalSuites).toEqual(["beir_scifact_full"]);
    expect(bundle.separation.cortexAuthoredSuites).toEqual(["ocr_value_protocol"]);
    expect(bundle.separation.mixedOriginSuites).toEqual([]);

    const beirMatrix = bundle.externalRegistry.entries.find(
      (entry) => entry.id === "beir_scifact_full",
    )!;
    const longmemMatrix = bundle.externalRegistry.entries.find(
      (entry) => entry.id === "longmemeval_s_full",
    )!;
    expect(beirMatrix.status).toBe("canonical_available");
    expect(beirMatrix.canonicalEligible).toBe(true);
    expect(longmemMatrix.status).toBe("unavailable_live_data");
    expect(longmemMatrix.canonicalEligible).toBe(false);
    expect(longmemMatrix.prerequisites).toContain("live_dataset:longmemeval_s_full");

    // Unavailable permissioned real OCR samples stay unavailable / local-only.
    const realOcr = bundle.datasets.find((dataset) => dataset.id === "ocr_real_samples")!;
    expect(realOcr.origin).toBe("external");
    expect(realOcr.status).toBe("unavailable");
    expect(realOcr.requiresPermission).toBe(true);
    expect(realOcr.usesFixtureFallback).toBe(false);
    expect(realOcr.fallbackDatasetId).toBeNull();
    expect(bundle.ocrProtocol.realSamples.status).toBe("unavailable");
    expect(bundle.ocrProtocol.realSamples.committedThirdPartyContent).toBe(false);
    expect(bundle.ocrProtocol.realSamples.localOnly).toBe(true);
    expect(bundle.ocrProtocol.origin).toBe("cortex_authored");
    expect(bundle.ocrProtocol.synthetic).toBe(true);

    const manifestResult = verifyBenchmarkManifest(bundle.manifest);
    expect(manifestResult.ok).toBe(true);
    expect(manifestResult.canonicalEligible).toBe(true);
    const objects = verifySubmissionObjects(
      buildReproductionSubmission(bundle.manifest),
      bundle.manifest,
    );
    expect(objects.ok).toBe(true);
    expect(objects.errors).toEqual([]);
    const dir = writeBundleDir(bundle);
    expect(verifyReproductionBundleFile(join(dir, "reproduction-bundle.json")).ok).toBe(true);
    expect(verifySubmissionDirectory(dir).ok).toBe(true);
  });

  test("OCR correction protocol passes post-correction and preserves neighbor span", () => {
    const ocr = buildOcrProtocolCheck();
    expect(ocr.fixtureId).toBe(OCR_FIXTURE_ID);
    expect(ocr.origin).toBe("cortex_authored");
    expect(ocr.synthetic).toBe(true);
    expect(ocr.label).toBe("cortex_authored_synthetic_ocr_protocol");
    expect(ocr.realSamples.status).toBe("unavailable");
    expect(ocr.realSamples.committedThirdPartyContent).toBe(false);
    expect(ocr.postCorrection).toMatchObject({
      total: 5,
      correct: 5,
      accuracy: 1,
      integrityOk: true,
      staleAnswers: 0,
      wrongUnitAnswers: 0,
      forbiddenQuestions: 0,
    });
    expect(ocr.stalePreCorrection).toMatchObject({
      total: 5,
      correct: 4,
      integrityOk: false,
      staleAnswers: 1,
      forbiddenQuestions: 1,
    });
    expect(ocr.uncorrectedFixture).toMatchObject({ total: 5, correct: 4 });
    expect(ocr.protocolChecks).toEqual({
      correctionAppliedWithoutPageShift: true,
      postCorrectionAllCorrect: true,
      staleValueFailsIntegrity: true,
      staleSpanFailsIntegrity: true,
      wrongUnitFailsCorrectness: true,
      exactPageSpanRequired: true,
      neighborSpanPreserved: true,
    });
    expect(ocr.correctionSummary.neighborSpanPreserved).toBe(true);
    expect(ocr.correctionSummary.neighborSpanQuote).toBe("Lubricant: 30 ml");
    expect(ocr.correctionSummary.pageNumbers).toEqual([1, 2, 3]);
    expect(ocr.correctionSummary.ocrQuoteSha256).not.toBe(
      ocr.correctionSummary.correctedQuoteSha256,
    );

    const effective = applyOcrCorrections(OCR_VALUE_PAGES, OCR_VALUE_CORRECTIONS);
    const page3 = effective.find((page) => page.page === 3)!;
    expect(page3.text).toContain("Service interval: 14 days");
    expect(page3.text).not.toContain("Service interval: 14 weeks");
    expect(page3.text).toContain("Lubricant: 30 ml");
    expect(effective.find((page) => page.page === 2)!.text).toContain("Maximum load: 150 kg");

    const post = scoreOcrValueFixture(exactAnswers());
    expect(post.correct).toBe(5);
    expect(post.integrityOk).toBe(true);
    const stale = scoreOcrValueFixture(
      exactAnswers().map((answer) =>
        answer.id === "val-service-interval-01"
          ? { ...answer, unit: "weeks", quote: "Service interval: 14 weeks" }
          : answer,
      ),
    );
    expect(stale.correct).toBe(4);
    expect(stale.integrityOk).toBe(false);
    expect(stale.staleAnswers).toBe(1);
    expect(stale.forbiddenQuestions).toBe(1);
  });

  test("cold offline verification rehearsal succeeds in isolated temp dir with zero network", () => {
    const repoFile = join(process.cwd(), "evals/reproduce/src/bundle-w55.ts");
    const repoBefore = readFileSync(repoFile, "utf8");
    const originalFetch = globalThis.fetch;
    const rehearsal = runColdOfflineRehearsal({ runChild: true, keepTemp: false });

    expect(rehearsal.ok).toBe(true);
    expect(rehearsal.mode).toBe("fixture");
    expect(rehearsal.networkCalls).toBe(0);
    expect(rehearsal.childNetworkCalls).toBe(0);
    expect(rehearsal.childExitCode).toBe(0);
    expect(rehearsal.childOk).toBe(true);
    expect(rehearsal.filesUnchanged).toBe(true);
    expect(rehearsal.kept).toBe(false);
    expect(rehearsal.checks).toEqual({
      bundleOk: true,
      submissionOk: true,
      manifestOk: true,
      zeroNetwork: true,
      filesUnchanged: true,
      isolatedTempDir: true,
      sanitizedChildOk: true,
    });
    expect(rehearsal.bundleVerification.ok).toBe(true);
    expect(rehearsal.submissionVerification.ok).toBe(true);
    expect(rehearsal.manifestVerification.ok).toBe(true);
    expect(rehearsal.files).toEqual(
      expect.arrayContaining(["reproduction-bundle.json", "manifest.json", "submission.json"]),
    );
    expect(existsSync(rehearsal.tempDir)).toBe(false);
    expect(globalThis.fetch).toBe(originalFetch);
    expect(readFileSync(repoFile, "utf8")).toBe(repoBefore);

    const canonicalRehearsal = runColdOfflineRehearsal({
      mode: "canonical",
      runChild: true,
      keepTemp: false,
    });
    expect(canonicalRehearsal.ok).toBe(true);
    expect(canonicalRehearsal.mode).toBe("canonical");
    expect(canonicalRehearsal.bundleVerification.summary?.canonicalEligible).toBe(true);
    expect(canonicalRehearsal.checks.zeroNetwork).toBe(true);
    expect(canonicalRehearsal.childExitCode).toBe(0);
  });
});

/* --------------------------------------------- original untouched verifiers */

describe("original W50 verifiers — independent positive and negative controls", () => {
  test("positive canonical and fixture manifests pass original verifiers", () => {
    const canonical = buildCanonicalReproductionBundle();
    const canonicalManifest = verifyBenchmarkManifest(canonical.manifest);
    expect(canonicalManifest.ok).toBe(true);
    expect(canonicalManifest.canonicalEligible).toBe(true);
    expect(canonicalManifest.externalSuites).toEqual(["beir_scifact_full"]);
    expect(canonicalManifest.authoredSuites).toEqual(["ocr_value_protocol"]);
    expect(
      verifySubmissionObjects(
        buildReproductionSubmission(canonical.manifest),
        canonical.manifest,
      ).ok,
    ).toBe(true);

    const fixture = buildFixtureReproductionBundle();
    const fixtureManifest = verifyBenchmarkManifest(fixture.manifest);
    expect(fixtureManifest.ok).toBe(true);
    expect(fixtureManifest.canonicalEligible).toBe(false);
    expect(fixtureManifest.externalSuites).toEqual([]);
    expect(
      verifySubmissionObjects(
        buildReproductionSubmission(fixture.manifest),
        fixture.manifest,
      ).ok,
    ).toBe(true);
  });

  test("empty suites rejected at submission boundary despite manifest warning", () => {
    const canonical = buildCanonicalReproductionBundle();
    const empty = clone(canonical.manifest);
    empty.suites = [];
    empty.canonicalEligible = false;
    const resigned = resignManifest(empty);
    const manifestResult = verifyBenchmarkManifest(resigned);
    expect(manifestResult.ok).toBe(true);
    expect(manifestResult.warnings).toContain("suites is empty");
    expect(manifestResult.canonicalEligible).toBe(false);

    const objects = verifySubmissionObjects(
      buildReproductionSubmission(resigned),
      resigned,
    );
    expect(objects.ok).toBe(false);
    expect(objects.errors.some((issue) => issue.code === "manifest_no_suites")).toBe(true);
    const dir = writeBundleDir(
      { ...canonical, manifest: resigned, canonicalEligible: false },
      buildReproductionSubmission(resigned),
    );
    const directoryResult = verifySubmissionDirectory(dir);
    expect(directoryResult.ok).toBe(false);
    expect(directoryResult.errors.some((issue) => issue.code === "manifest_no_suites")).toBe(true);
  });

  test("missing suite receipt fields rejected by original verifiers", () => {
    const canonical = buildCanonicalReproductionBundle();
    const broken = clone(canonical.manifest);
    const first = broken.suites[0] as unknown as Record<string, unknown>;
    delete first.n;
    delete first.status;
    const resigned = resignManifest(broken);
    const manifestResult = verifyBenchmarkManifest(resigned);
    expect(manifestResult.ok).toBe(false);
    expect(manifestResult.errors.some((error) => error.includes("suites[0].n"))).toBe(true);
    expect(manifestResult.errors.some((error) => error.includes("suites[0].status"))).toBe(true);
    const objects = verifySubmissionObjects(
      buildReproductionSubmission(resigned),
      resigned,
    );
    expect(objects.ok).toBe(false);
    expect(objects.errors.some((issue) => issue.code === "manifest_invalid")).toBe(true);
  });

  test("incomplete partial run claiming canonicalEligible:true rejected", () => {
    const canonical = buildCanonicalReproductionBundle();
    const partial = clone(canonical.manifest);
    partial.status = "partial";
    partial.suites[0]!.status = "partial";
    partial.canonicalEligible = true;
    const resigned = resignManifest(partial);
    const manifestResult = verifyBenchmarkManifest(resigned);
    expect(manifestResult.ok).toBe(false);
    expect(
      manifestResult.errors.some((error) => error.includes("canonicalEligible is true")),
    ).toBe(true);
    const objects = verifySubmissionObjects(
      buildReproductionSubmission(resigned),
      resigned,
    );
    expect(objects.ok).toBe(false);
    expect(objects.errors.some((issue) => issue.code === "manifest_invalid")).toBe(true);
  });

  test("tampered manifest digest and dataset hash rejected", () => {
    const canonical = buildCanonicalReproductionBundle();
    const tamperedDigest = clone(canonical.manifest);
    tamperedDigest.manifestSha256 = "c".repeat(64);
    const digestResult = verifyBenchmarkManifest(tamperedDigest);
    expect(digestResult.ok).toBe(false);
    expect(digestResult.errors.some((error) => error.includes("manifestSha256 mismatch"))).toBe(true);

    const tamperedDataset = clone(canonical.manifest);
    tamperedDataset.datasets[0]!.contentSha256 = "c".repeat(64);
    const datasetResult = verifyBenchmarkManifest(tamperedDataset);
    expect(datasetResult.ok).toBe(false);
    expect(datasetResult.errors.some((error) => error.includes("manifestSha256 mismatch"))).toBe(true);

    const objects = verifySubmissionObjects(
      buildReproductionSubmission(canonical.manifest),
      tamperedDigest,
    );
    expect(objects.ok).toBe(false);
    expect(objects.errors.some((issue) => issue.code === "manifest_invalid")).toBe(true);
  });

  test("degraded fallback accepted only as noncanonical; forged canonical rejected", () => {
    const canonical = buildCanonicalReproductionBundle();
    const honest = clone(canonical.manifest);
    honest.models.reranker = {
      model: "cpu-cross-feature-fallback",
      degraded: true,
      degradedReason: "onnx reranker unavailable",
    };
    honest.canonicalEligible = false;
    const honestResigned = resignManifest(honest);
    const manifestResult = verifyBenchmarkManifest(honestResigned);
    expect(manifestResult.ok).toBe(true);
    expect(manifestResult.canonicalEligible).toBe(false);
    expect(
      manifestResult.warnings.some(
        (warning) =>
          warning.includes("reranker is degraded") &&
          warning.includes("onnx reranker unavailable"),
      ),
    ).toBe(true);
    expect(
      verifySubmissionObjects(
        buildReproductionSubmission(honestResigned),
        honestResigned,
      ).ok,
    ).toBe(true);

    const forged = clone(honest);
    forged.canonicalEligible = true;
    const forgedResigned = resignManifest(forged);
    const forgedResult = verifyBenchmarkManifest(forgedResigned);
    expect(forgedResult.ok).toBe(false);
    expect(
      forgedResult.errors.some((error) => error.includes("canonicalEligible is true")),
    ).toBe(true);
    expect(
      verifySubmissionObjects(
        buildReproductionSubmission(forgedResigned),
        forgedResigned,
      ).ok,
    ).toBe(false);
  });

  test("relabelled origin requires a new submission digest in original verifiers", () => {
    const canonical = buildCanonicalReproductionBundle();
    const relabelled = clone(canonical.manifest);
    relabelled.datasets[0]!.origin = "cortex_authored";
    relabelled.suites[0]!.origin = "cortex_authored";
    const resigned = resignManifest(relabelled);
    const manifestResult = verifyBenchmarkManifest(resigned);
    expect(manifestResult.ok).toBe(true);
    expect(manifestResult.externalSuites).toEqual([]);
    expect(manifestResult.authoredSuites).toEqual(["beir_scifact_full", "ocr_value_protocol"]);

    const stale = verifySubmissionObjects(
      buildReproductionSubmission(canonical.manifest),
      resigned,
    );
    expect(stale.ok).toBe(false);
    expect(stale.errors.some((issue) => issue.code === "manifest_sha256_mismatch")).toBe(true);
    const refreshed = verifySubmissionObjects(
      buildReproductionSubmission(resigned),
      resigned,
    );
    expect(refreshed.ok).toBe(true);
  });
});

/* ------------------------------------------- W55 strict discriminating negatives */

describe("W55 bundle verifier — discriminating negatives", () => {
  test("rejects empty suites and empty results even when rehashed", () => {
    const bundle = buildFixtureReproductionBundle();
    let next = mutateManifest(bundle, (manifest) => {
      manifest.suites = [];
    });
    next.results = { external: [], cortex_authored: [] };
    next.separation = {
      externalSuites: [],
      cortexAuthoredSuites: [],
      fixtureSuites: [],
      canonicalSuites: [],
      mixedOriginSuites: [],
    };
    next.canonicalEligible = true;
    next = resignReproductionBundle(next);
    const result = verifyReproductionBundle(next);
    expect(result.ok).toBe(false);
    expect(errorCodes(result)).toContain("empty_suites");
    expect(errorCodes(result)).toContain("forge_canonical_eligible");
    expect(result.summary?.totalSuites).toBe(0);
  });

  test("forged canonicalEligible:true on a fixture run is rejected", () => {
    const fixture = buildFixtureReproductionBundle();
    const next = clone(fixture);
    next.results.cortex_authored[0]!.canonicalEligible = true;
    const result = verifyReproductionBundle(resignReproductionBundle(next));
    expect(result.ok).toBe(false);
    expect(errorCodes(result)).toContain("forge_canonical_eligible");
    expect(result.summary?.canonicalEligible).toBe(false);
  });

  test("rejects a missing suite receipt object and an orphan manifest suite", () => {
    const bundle = buildFixtureReproductionBundle();

    const missingReceipt = clone(bundle);
    delete (missingReceipt.results.cortex_authored[0] as unknown as Record<string, unknown>)
      .receipt;
    missingReceipt.bundleSha256 = computeReproductionBundleDigest(missingReceipt);
    const receiptResult = verifyReproductionBundle(missingReceipt);
    expect(receiptResult.ok).toBe(false);
    expect(errorCodes(receiptResult)).toContain("suite_receipt_missing");

    let orphan = mutateManifest(bundle, (manifest) => {
      manifest.suites = manifest.suites.filter(
        (suite) => suite.id !== "fixture.beir_scifact_full",
      );
    });
    orphan.bundleSha256 = computeReproductionBundleDigest(orphan);
    const orphanResult = verifyReproductionBundle(orphan);
    expect(orphanResult.ok).toBe(false);
    expect(errorCodes(orphanResult)).toContain("suite_receipt_missing");
  });

  test("rejects incomplete/partial runs claiming canonicalEligible:true", () => {
    const canonical = buildCanonicalReproductionBundle();
    let next = mutateManifest(canonical, (manifest) => {
      manifest.status = "partial";
      manifest.suites[0]!.status = "partial";
      manifest.canonicalEligible = true;
    });
    const external = next.results.external[0]!;
    external.status = "partial";
    external.receipt.status = "partial";
    external.incompleteReasons = ["skipped_required_queries"];
    external.canonicalEligible = true;
    next.results.external[0] = resealBundleResult(external);
    next.canonicalEligible = true;
    next = resignReproductionBundle(next);
    const result = verifyReproductionBundle(next);
    expect(result.ok).toBe(false);
    expect(errorCodes(result)).toContain("forge_canonical_eligible");
    expect(errorCodes(result)).toContain("incomplete_canonical_claim");
    expect(verifyBenchmarkManifest(next.manifest).ok).toBe(false);

    let fixtureClaim = clone(buildFixtureReproductionBundle());
    const first = fixtureClaim.results.cortex_authored[0]!;
    first.runKind = "canonical";
    first.canonicalEligible = true;
    fixtureClaim.results.cortex_authored[0] = first;
    fixtureClaim.separation.fixtureSuites = fixtureClaim.separation.fixtureSuites.filter(
      (id) => id !== first.suiteId,
    );
    fixtureClaim.separation.canonicalSuites = [...fixtureClaim.separation.canonicalSuites, first.suiteId];
    fixtureClaim.canonicalEligible = true;
    fixtureClaim.bundleSha256 = computeReproductionBundleDigest(fixtureClaim);
    const fixtureResult = verifyReproductionBundle(fixtureClaim);
    expect(fixtureResult.ok).toBe(false);
    expect(errorCodes(fixtureResult)).toContain("forge_canonical_eligible");
    expect(errorCodes(fixtureResult)).toContain("fixture_canonical_mix");
  });

  test("rejects altered hashes, receipt digests and dataset digests", () => {
    const fixture = buildFixtureReproductionBundle();

    const badBundleSha = clone(fixture);
    badBundleSha.bundleSha256 = "c".repeat(64);
    const shaResult = verifyReproductionBundle(badBundleSha);
    expect(shaResult.ok).toBe(false);
    expect(errorCodes(shaResult)).toContain("bundle_sha256_mismatch");

    const badReceipt = clone(fixture);
    badReceipt.results.cortex_authored[0]!.receipt.score = 0.5;
    const receiptResult = verifyReproductionBundle(resignReproductionBundle(badReceipt));
    expect(receiptResult.ok).toBe(false);
    expect(errorCodes(receiptResult)).toContain("receipt_digest_mismatch");
    expect(errorCodes(receiptResult)).toContain("suite_receipt_mismatch");

    const badDataset = clone(fixture);
    badDataset.datasets[0]!.contentSha256 = "c".repeat(64);
    const datasetResult = verifyReproductionBundle(resignReproductionBundle(badDataset));
    expect(datasetResult.ok).toBe(false);
    expect(errorCodes(datasetResult)).toContain("dataset_digest_mismatch");

    const badManifest = clone(buildCanonicalReproductionBundle());
    badManifest.manifest.suites[0]!.score = 0.5;
    const manifestResult = verifyReproductionBundle(badManifest);
    expect(manifestResult.ok).toBe(false);
    expect(errorCodes(manifestResult)).toContain("manifest_invalid");
    expect(hasIssue(manifestResult, "manifestSha256 mismatch")).toBe(true);
  });

  test("rejects fixture masquerading as canonical external", () => {
    const fixture = buildFixtureReproductionBundle();

    let externalManifest = clone(fixture);
    externalManifest.manifest.suites[0]!.origin = "external";
    externalManifest.manifest.datasets[0]!.origin = "external";
    externalManifest.manifest = resignManifest(externalManifest.manifest);
    externalManifest.bundleSha256 = computeReproductionBundleDigest(externalManifest);
    const original = verifyBenchmarkManifest(externalManifest.manifest);
    expect(original.ok).toBe(false);
    expect(original.errors.some((error) => error.includes("fixture manifests"))).toBe(true);
    const manifestResult = verifyReproductionBundle(externalManifest);
    expect(manifestResult.ok).toBe(false);
    expect(errorCodes(manifestResult)).toContain("fixture_external_mix");

    const movedExternal = clone(fixture);
    const moved = clone(movedExternal.results.cortex_authored[0]!);
    moved.origin = "external";
    moved.receipt.origin = "external";
    moved.runKind = "canonical";
    moved.canonicalEligible = true;
    const resealedMoved = resealBundleResult(moved);
    movedExternal.results.cortex_authored.shift();
    movedExternal.results.external.push(resealedMoved);
    movedExternal.separation = {
      externalSuites: [resealedMoved.suiteId],
      cortexAuthoredSuites: movedExternal.results.cortex_authored.map((entry) => entry.suiteId),
      fixtureSuites: movedExternal.results.cortex_authored.map((entry) => entry.suiteId),
      canonicalSuites: [resealedMoved.suiteId],
      mixedOriginSuites: [],
    };
    const masqueradeResult = verifyReproductionBundle(
      resignReproductionBundle(movedExternal),
    );
    expect(masqueradeResult.ok).toBe(false);
    expect(errorCodes(masqueradeResult)).toContain("fixture_masquerade_as_external");
    expect(errorCodes(masqueradeResult)).toContain("fixture_external_mix");
  });

  test("rejects raw private query fields, secrets, internal URLs and home paths", () => {
    const fixture = buildFixtureReproductionBundle();

    const rawField = clone(fixture);
    (rawField.results.cortex_authored[0]!.querySummaries[0] as unknown as Record<string, unknown>)
      .question = "raw private question text that must never appear";
    const rawResult = verifyReproductionBundle(resignReproductionBundle(rawField));
    expect(rawResult.ok).toBe(false);
    expect(errorCodes(rawResult)).toContain("raw_query_field");

    const leaky = clone(fixture);
    leaky.adverseCases[0]!.description +=
      " leaked Bearer abcdefgh1234 at https://cortex-db.internal/private via /home/alice/data with sk-abc123456";
    const leakResult = verifyReproductionBundle(resignReproductionBundle(leaky));
    expect(leakResult.ok).toBe(false);
    expect(errorCodes(leakResult)).toContain("leak:private_url");
    expect(errorCodes(leakResult)).toContain("leak:bearer_token");
    expect(errorCodes(leakResult)).toContain("leak:api_key");
    expect(errorCodes(leakResult)).toContain("leak:private_path");
  });

  test("rejects stale pre-correction OCR value/span integrity and altered correction hashes", () => {
    const fixture = buildFixtureReproductionBundle();

    const staleClaim = clone(fixture);
    staleClaim.ocrProtocol.postCorrection.integrityOk = false;
    staleClaim.ocrProtocol.protocolChecks.postCorrectionAllCorrect = false;
    const staleClaimResult = verifyReproductionBundle(resignReproductionBundle(staleClaim));
    expect(staleClaimResult.ok).toBe(false);
    expect(errorCodes(staleClaimResult)).toContain("ocr_post_correction_mismatch");
    expect(errorCodes(staleClaimResult)).toContain("ocr_protocol_integrity");
    expect(errorCodes(staleClaimResult)).toContain("ocr_protocol_check_failed");

    const staleIntegrity = clone(fixture);
    staleIntegrity.ocrProtocol.stalePreCorrection.integrityOk = true;
    const staleIntegrityResult = verifyReproductionBundle(
      resignReproductionBundle(staleIntegrity),
    );
    expect(staleIntegrityResult.ok).toBe(false);
    expect(errorCodes(staleIntegrityResult)).toContain("ocr_stale_pre_correction_mismatch");
    expect(errorCodes(staleIntegrityResult)).toContain("ocr_stale_value_integrity");

    const staleHash = clone(fixture);
    staleHash.ocrProtocol.correctionSummary.correctedQuoteSha256 =
      staleHash.ocrProtocol.correctionSummary.ocrQuoteSha256;
    const staleHashResult = verifyReproductionBundle(resignReproductionBundle(staleHash));
    expect(staleHashResult.ok).toBe(false);
    expect(errorCodes(staleHashResult)).toContain("ocr_correction_hash_mismatch");

    const neighborShifted = clone(fixture);
    neighborShifted.ocrProtocol.correctionSummary.neighborSpanPreserved = false;
    neighborShifted.ocrProtocol.protocolChecks.neighborSpanPreserved = false;
    const neighborResult = verifyReproductionBundle(
      resignReproductionBundle(neighborShifted),
    );
    expect(neighborResult.ok).toBe(false);
    expect(errorCodes(neighborResult)).toContain("ocr_neighbor_span_shifted");
  });

  test("permissioned/third-party datasets stay explicitly unavailable and never fall back to fixture", () => {
    const fixture = buildFixtureReproductionBundle();
    expect(verifyReproductionBundle(fixture).ok).toBe(true);
    const longmem = fixture.datasets.find((dataset) => dataset.id === "longmemeval_s_full")!;
    const realOcr = fixture.datasets.find((dataset) => dataset.id === "ocr_real_samples")!;
    expect(longmem.status).toBe("unavailable");
    expect(longmem.fallbackDatasetId).toBeNull();
    expect(longmem.usesFixtureFallback).toBe(false);
    expect(realOcr.status).toBe("unavailable");
    expect(realOcr.fallbackDatasetId).toBeNull();
    expect(realOcr.usesFixtureFallback).toBe(false);
    expect(fixture.results.external).toEqual([]);
    expect(fixture.manifest.flags.fixture).toBe(true);

    const fallback = clone(fixture);
    const target = fallback.datasets.find((dataset) => dataset.id === "longmemeval_s_full")!;
    target.fallbackDatasetId = "fixture.longmemeval_s_full";
    target.usesFixtureFallback = true;
    const fallbackResult = verifyReproductionBundle(resignReproductionBundle(fallback));
    expect(fallbackResult.ok).toBe(false);
    expect(errorCodes(fallbackResult)).toContain("unavailable_dataset_fixture_fallback");
    expect(errorCodes(fallbackResult)).toContain("fixture_fallback_claimed");

    const availableReal = clone(fixture);
    const realDataset = availableReal.datasets.find(
      (dataset) => dataset.id === "ocr_real_samples",
    )!;
    realDataset.status = "available";
    realDataset.contentSha256 = "d".repeat(64);
    realDataset.splitHash = "e".repeat(64);
    const availableResult = verifyReproductionBundle(resignReproductionBundle(availableReal));
    expect(availableResult.ok).toBe(false);
    expect(errorCodes(availableResult)).toContain("permissioned_real_ocr_available");

    const protocolReal = clone(fixture);
    (protocolReal.ocrProtocol.realSamples as unknown as Record<string, unknown>).status =
      "available";
    const protocolResult = verifyReproductionBundle(resignReproductionBundle(protocolReal));
    expect(protocolResult.ok).toBe(false);
    expect(errorCodes(protocolResult)).toContain("permissioned_real_ocr_available");
  });

  test("rejects mixed origins and relabelled external registry origins", () => {
    const canonical = buildCanonicalReproductionBundle();

    const duplicate = clone(canonical);
    const copied = clone(duplicate.results.external[0]!);
    copied.id = "run-beir-authored-copy";
    copied.origin = "cortex_authored";
    copied.receipt.origin = "cortex_authored";
    const resealedCopy = resealBundleResult(copied);
    duplicate.results.cortex_authored.push(resealedCopy as BundleResult);
    const duplicateResult = verifyReproductionBundle(resignReproductionBundle(duplicate));
    expect(duplicateResult.ok).toBe(false);
    expect(errorCodes(duplicateResult)).toContain("duplicate_suite");
    expect(errorCodes(duplicateResult)).toContain("mixed_origins");
    expect(errorCodes(duplicateResult)).toContain("separation_mismatch");

    let relabelled = clone(canonical);
    relabelled.manifest.datasets[0]!.origin = "cortex_authored";
    relabelled.manifest.suites[0]!.origin = "cortex_authored";
    relabelled.manifest = resignManifest(relabelled.manifest);
    const moved = clone(relabelled.results.external[0]!);
    moved.origin = "cortex_authored";
    moved.receipt.origin = "cortex_authored";
    const resealed = resealBundleResult(moved);
    relabelled.results.external = [];
    relabelled.results.cortex_authored.unshift(resealed);
    relabelled.separation = {
      externalSuites: [],
      cortexAuthoredSuites: ["beir_scifact_full", "ocr_value_protocol"],
      fixtureSuites: [],
      canonicalSuites: ["beir_scifact_full", "ocr_value_protocol"],
      mixedOriginSuites: [],
    };
    relabelled = resignReproductionBundle(relabelled);
    // Original W50 verifier allows a rehashed relabel; W55 enforces registry origin.
    expect(verifyBenchmarkManifest(relabelled.manifest).ok).toBe(true);
    const relabelResult = verifyReproductionBundle(relabelled);
    expect(relabelResult.ok).toBe(false);
    expect(errorCodes(relabelResult)).toContain("origin_relabeled");
  });

  test("degraded fallback accepted only as noncanonical and forged canonical rejected", () => {
    const canonical = buildCanonicalReproductionBundle();

    let honest = mutateManifest(canonical, (manifest) => {
      manifest.models.reranker = {
        model: "cpu-cross-feature-fallback",
        degraded: true,
        degradedReason: "onnx reranker unavailable",
      };
      manifest.canonicalEligible = false;
    });
    honest.canonicalEligible = false;
    honest.results.external[0]!.canonicalEligible = false;
    honest.results.cortex_authored[0]!.canonicalEligible = false;
    honest.commands = honest.commands.map((command) => ({
      ...command,
      canonicalEligible: false,
    }));
    honest = resignReproductionBundle(honest);
    const honestResult = verifyReproductionBundle(honest);
    expect(honestResult.ok).toBe(true);
    expect(honestResult.summary?.canonicalEligible).toBe(false);
    expect(
      honestResult.manifestVerification?.warnings.some((warning) =>
        warning.includes("reranker is degraded"),
      ),
    ).toBe(true);

    const forged = mutateManifest(canonical, (manifest) => {
      manifest.models.reranker = {
        model: "cpu-cross-feature-fallback",
        degraded: true,
        degradedReason: "onnx reranker unavailable",
      };
      manifest.canonicalEligible = true;
    });
    const forgedResult = verifyReproductionBundle(forged);
    expect(forgedResult.ok).toBe(false);
    expect(errorCodes(forgedResult)).toContain("forge_canonical_eligible");
    expect(forgedResult.manifestVerification?.ok).toBe(false);
  });

  test("requires the full external registry matrix, reader-budget slots and product limits", () => {
    const fixture = buildFixtureReproductionBundle();

    const missingRegistry = clone(fixture);
    missingRegistry.externalRegistry.entries = missingRegistry.externalRegistry.entries.filter(
      (entry) => entry.id !== "bright_full",
    );
    const registryResult = verifyReproductionBundle(
      resignReproductionBundle(missingRegistry),
    );
    expect(registryResult.ok).toBe(false);
    expect(errorCodes(registryResult)).toContain("external_registry_missing_entry");

    const missingBudget = clone(fixture);
    missingBudget.externalRegistry.readerBudgetExperiments =
      missingBudget.externalRegistry.readerBudgetExperiments.filter(
        (slot) => slot.budgetTokens !== 16000,
      );
    const budgetResult = verifyReproductionBundle(resignReproductionBundle(missingBudget));
    expect(budgetResult.ok).toBe(false);
    expect(errorCodes(budgetResult)).toContain("reader_budget_missing");

    const raisedCap = clone(fixture);
    raisedCap.productLimits.raisedTransportCapForTest = true;
    raisedCap.externalRegistry.readerBudgetExperiments[0]!.raisedTransportCap = true;
    raisedCap.externalRegistry.readerBudgetExperiments[0]!.productLimitRespected = false;
    const capResult = verifyReproductionBundle(resignReproductionBundle(raisedCap));
    expect(capResult.ok).toBe(false);
    expect(errorCodes(capResult)).toContain("product_limit_violation");
  });

  test("bundle digest helper and file verifier reject malformed input", () => {
    const fixture = buildFixtureReproductionBundle();
    expect(computeReproductionBundleDigest(fixture)).toBe(fixture.bundleSha256);
    expect(computeReceiptSha256(fixture.results.cortex_authored[0]!.receipt)).toBe(
      fixture.results.cortex_authored[0]!.receiptSha256,
    );
    const dir = tempDir("cortex-w55-bad-bundle-");
    const missingPath = join(dir, "does-not-exist.json");
    const missing = verifyReproductionBundleFile(missingPath);
    expect(missing.ok).toBe(false);
    expect(errorCodes(missing)).toContain("bundle_file_read_error");
    const badJsonPath = join(dir, "bad.json");
    writeFileSync(badJsonPath, "{not json");
    const badJson = verifyReproductionBundleFile(badJsonPath);
    expect(badJson.ok).toBe(false);
    expect(errorCodes(badJson)).toContain("bundle_json_parse_error");
    expect(verifyReproductionBundle("not-object").ok).toBe(false);

    // Canonical builder option is available through the generic entry point.
    const canonical = buildReproductionBundle({ mode: "canonical" });
    expect(canonical.canonicalEligible).toBe(true);
    expect(verifyReproductionBundle(canonical).ok).toBe(true);
    expect(verifyReproductionBundle(buildReproductionBundle({ mode: "fixture" })).ok).toBe(true);
  });
});
