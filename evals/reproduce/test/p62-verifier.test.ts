/**
 * P62 §9 strict offline qualification receipt verifier controls.
 *
 * Synthetic bundles live in temp dirs; zero network, zero tracked-file writes.
 */

import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  REASON_CODES,
  computeQualificationManifestDigest,
  verifyQualificationBundle,
  type QualificationVerificationResult,
} from "../src/p62-verifier.ts";
import { sha256Hex } from "../../credibility/src/manifest.ts";

const dirs: Array<() => void> = [];
afterAll(() => {
  while (dirs.length > 0) dirs.pop()?.();
});

const SPLIT_HASH = sha256Hex("qualification-split-standard-v1");
const STALE_SPLIT_HASH = sha256Hex("qualification-split-standard-v0");
const B0_COMMIT = "a".repeat(40);
const CANDIDATE_COMMIT = "b".repeat(40);
const EVALUATOR_COMMIT = "c".repeat(40);
const B0_PACKAGE = sha256Hex("b0-package-bytes");
const CANDIDATE_PACKAGE = sha256Hex("candidate-package-bytes");
const QUERY_IDS = ["q-001", "q-002", "q-003", "q-004"];
const MODELS = {
  embedder: "embed-a",
  reranker: "rerank-a",
  ingestModel: "ingest-a",
  decomposerModel: "decompose-a",
  readerModel: "reader-a",
  judgeModel: "judge-a",
};

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function makeReceipt(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const arm = overrides.arm === "candidate" ? "candidate" : "B0";
  const trackId = typeof overrides.trackId === "string" ? overrides.trackId : "ladder";
  const suiteId =
    typeof overrides.suiteId === "string" ? overrides.suiteId : "tier-ladder";
  const id =
    typeof overrides.id === "string"
      ? overrides.id
      : `${trackId}-${arm === "B0" ? "b0" : "candidate"}`;
  const isUnmeasured = overrides.status === "unmeasured";
  return {
    schema: "cortex/qualification-receipt@1",
    id,
    trackId,
    suiteId,
    arm,
    runKind: "canonical",
    status: "complete",
    healthy: true,
    degraded: false,
    fallbackUsed: false,
    degradedReasons: [],
    fallbacks: [],
    canonicalEligible: true,
    qualified: true,
    gitCommit: arm === "B0" ? B0_COMMIT : CANDIDATE_COMMIT,
    packageDigest: arm === "B0" ? B0_PACKAGE : CANDIDATE_PACKAGE,
    evaluatorCommit: EVALUATOR_COMMIT,
    provider: "local-cpu",
    models: { ...MODELS },
    splitId: "standard-ladder-v1",
    splitHash: SPLIT_HASH,
    queryIds: isUnmeasured ? [] : [...QUERY_IDS],
    queryCount: isUnmeasured ? 0 : QUERY_IDS.length,
    providerErrors: 0,
    publicSafe: true,
    metrics: { score: arm === "B0" ? 67.59 : 74.1, note: "clean-room local evaluation" },
    reason: isUnmeasured ? "live dataset unavailable" : "all queries completed",
    ...overrides,
  };
}

function writeBundle(
  options: { partial?: boolean; mutate?: (manifest: any, receipts: Map<string, any>) => void } = {},
): { dir: string; manifest: any; receipts: Map<string, any> } {
  const dir = tempDir("cortex-p62-");
  const partial = options.partial === true;
  const receipts = new Map<string, any>();
  const receiptFiles: Array<{
    id: string;
    arm: "B0" | "candidate";
    path: string;
    content: Record<string, unknown>;
  }> = [];

  for (const arm of ["B0", "candidate"] as const) {
    const ladder = makeReceipt({
      id: `ladder-${arm === "B0" ? "b0" : "candidate"}`,
      trackId: "ladder",
      suiteId: "tier-ladder",
      arm,
    });
    receiptFiles.push({
      id: ladder.id as string,
      arm,
      path: `receipts/ladder-${arm === "B0" ? "b0" : "candidate"}.json`,
      content: ladder,
    });
    const external = makeReceipt(
      partial
        ? {
            id: `external-${arm === "B0" ? "b0" : "candidate"}`,
            trackId: "external",
            suiteId: "external-beir-scifact",
            arm,
            status: "unmeasured",
            healthy: false,
            degraded: true,
            canonicalEligible: false,
            qualified: false,
            degradedReasons: ["live BEIR dataset unavailable"],
            reason: "live dataset unavailable",
          }
        : {
            id: `external-${arm === "B0" ? "b0" : "candidate"}`,
            trackId: "external",
            suiteId: "external-beir-scifact",
            arm,
            metrics: { score: arm === "B0" ? 0.86 : 0.91, note: "clean-room BEIR evaluation" },
          },
    );
    receiptFiles.push({
      id: external.id as string,
      arm,
      path: `receipts/external-${arm === "B0" ? "b0" : "candidate"}.json`,
      content: external,
    });
  }

  const receiptDir = join(dir, "receipts");
  mkdirSync(receiptDir, { recursive: true });

  const manifestTracks = [
    {
      id: "ladder",
      suiteId: "tier-ladder",
      paired: true,
      splitHash: SPLIT_HASH,
      receipts: [] as any[],
    },
    {
      id: "external",
      suiteId: "external-beir-scifact",
      paired: true,
      splitHash: SPLIT_HASH,
      receipts: [] as any[],
    },
  ];
  const trackMap = new Map(manifestTracks.map((track) => [track.id, track]));
  for (const file of receiptFiles) {
    const serialized = `${JSON.stringify(file.content, null, 2)}\n`;
    writeFileSync(join(dir, file.path), serialized);
    receipts.set(file.path, file.content);
    const trackId = String(file.content.trackId);
    trackMap.get(trackId)?.receipts.push({
      id: file.id,
      arm: file.arm,
      path: file.path,
      sha256: sha256Hex(serialized),
    });
  }

  const manifest: any = {
    schema: "cortex/qualification-bundle@1",
    bundleId: partial ? "p62-partial-bundle" : "p62-complete-bundle",
    generatedAt: "2026-12-24T12:00:00.000Z",
    manifestSha256: "",
    publicSafe: true,
    split: {
      id: "standard-ladder-v1",
      splitHash: SPLIT_HASH,
      queryIds: [...QUERY_IDS],
      supersededHashes: [STALE_SPLIT_HASH],
    },
    baseline: {
      gitCommit: B0_COMMIT,
      packageDigest: B0_PACKAGE,
      cortexVersion: "2.2.0",
    },
    candidate: {
      gitCommit: CANDIDATE_COMMIT,
      packageDigest: CANDIDATE_PACKAGE,
      cortexVersion: "2.2.0",
    },
    tracks: manifestTracks,
    scorecard: [
      {
        id: "ladder-a-all-seven",
        claim: "ladder.a.all_seven_gain",
        trackId: "ladder",
        status: "pass",
        reason: ">=74 and +5 over B0",
      },
      {
        id: "ladder-d-five-core",
        claim: "ladder.d.five_core_floor",
        trackId: "ladder",
        status: "pass",
        reason: ">=94 and no decline from B0",
      },
      {
        id: "external-beir-scifact",
        claim: "external.beir_scifact.plus_0_05",
        trackId: "external",
        status: partial ? "unmeasured" : "pass",
        reason: partial ? "live dataset unavailable" : "+.05 with positive paired lower bound",
      },
    ],
    qualified: !partial,
    canonicalEligible: !partial,
  };
  options.mutate?.(manifest, receipts);
  manifest.manifestSha256 = computeQualificationManifestDigest(manifest);
  writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return { dir, manifest, receipts };
}

function updateManifest(dir: string, manifest: any, mutate: (m: any) => void): void {
  mutate(manifest);
  manifest.manifestSha256 = computeQualificationManifestDigest(manifest);
  writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
}

function updateReceipt(
  dir: string,
  manifest: any,
  receiptPath: string,
  mutate: (receipt: any) => void,
): void {
  const full = join(dir, receiptPath);
  const receipt = JSON.parse(readFileSync(full, "utf8"));
  mutate(receipt);
  const serialized = `${JSON.stringify(receipt, null, 2)}\n`;
  writeFileSync(full, serialized);
  for (const track of manifest.tracks) {
    for (const decl of track.receipts) {
      if (decl.path === receiptPath) decl.sha256 = sha256Hex(serialized);
    }
  }
  manifest.manifestSha256 = computeQualificationManifestDigest(manifest);
  writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
}

function codes(result: QualificationVerificationResult): string[] {
  return result.errors.map((issue) => issue.code);
}

function hasCode(result: QualificationVerificationResult, code: string): boolean {
  return codes(result).includes(code);
}

/* ---------------------------------------------------------- positive control */

describe("P62 qualification verifier — positive controls", () => {
  test("accepts a valid complete canonical bundle", () => {
    const { dir } = writeBundle();
    const result = verifyQualificationBundle(dir);

    expect(result.schema).toBe("cortex/qualification-verification@1");
    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.errors).toEqual([]);
    expect(result.summary.qualified).toBe(true);
    expect(result.summary.canonicalEligible).toBe(true);
    expect(result.summary.tracks).toBe(2);
    expect(result.summary.receiptsDeclared).toBe(4);
    expect(result.summary.receiptsVerified).toBe(4);
    expect(result.summary.passRows).toBe(3);
    expect(result.summary.unmeasuredRows).toBe(0);
    expect(result.allowedClaims).toEqual([
      "ladder.a.all_seven_gain",
      "ladder.d.five_core_floor",
      "external.beir_scifact.plus_0_05",
    ]);
    expect(result.blockedClaims).toEqual([]);
  });

  test("accepts an honest partial bundle and blocks only unmeasured claims", () => {
    const { dir } = writeBundle({ partial: true });
    const result = verifyQualificationBundle(dir);

    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.errors).toEqual([]);
    expect(result.summary.qualified).toBe(false);
    expect(result.summary.canonicalEligible).toBe(false);
    expect(result.summary.passRows).toBe(2);
    expect(result.summary.unmeasuredRows).toBe(1);
    expect(result.allowedClaims).toEqual([
      "ladder.a.all_seven_gain",
      "ladder.d.five_core_floor",
    ]);
    expect(result.blockedClaims).toEqual(["external.beir_scifact.plus_0_05"]);
    const externalRow = result.scorecard.find((row) => row.trackId === "external");
    expect(externalRow?.declaredStatus).toBe("unmeasured");
    expect(externalRow?.effectiveStatus).toBe("unmeasured");
    expect(externalRow?.allowed).toBe(false);
  });
});

/* ---------------------------------------------------------- negative controls */

describe("P62 qualification verifier — invalid promotion controls", () => {
  test("(a) rejects missing suite receipt", () => {
    const { dir } = writeBundle();
    unlinkSync(join(dir, "receipts/ladder-candidate.json"));
    const result = verifyQualificationBundle(dir);

    expect(result.ok).toBe(false);
    expect(hasCode(result, REASON_CODES.missingSuiteReceipt)).toBe(true);
    expect(result.allowedClaims).toEqual([]);
    expect(result.blockedClaims).toEqual([
      "ladder.a.all_seven_gain",
      "ladder.d.five_core_floor",
      "external.beir_scifact.plus_0_05",
    ]);
  });

  test("(b) rejects altered file hash", () => {
    const { dir } = writeBundle();
    const receiptPath = join(dir, "receipts/ladder-candidate.json");
    const raw = readFileSync(receiptPath, "utf8").replace(
      "clean-room local evaluation",
      "tampered local evaluation",
    );
    writeFileSync(receiptPath, raw);
    const result = verifyQualificationBundle(dir);

    expect(result.ok).toBe(false);
    expect(hasCode(result, REASON_CODES.alteredFileHash)).toBe(true);
    expect(result.allowedClaims).toEqual([]);
  });

  test("(c) rejects mock and fixture receipts claimed canonical/qualified", () => {
    const mock = writeBundle();
    updateReceipt(mock.dir, mock.manifest, "receipts/ladder-candidate.json", (receipt) => {
      receipt.runKind = "mock";
      receipt.canonicalEligible = true;
      receipt.qualified = true;
    });
    const mockResult = verifyQualificationBundle(mock.dir);
    expect(mockResult.ok).toBe(false);
    expect(hasCode(mockResult, REASON_CODES.mockReceiptClaimedCanonical)).toBe(true);

    const fixture = writeBundle();
    updateReceipt(fixture.dir, fixture.manifest, "receipts/external-candidate.json", (receipt) => {
      receipt.runKind = "fixture";
      receipt.canonicalEligible = true;
      receipt.qualified = true;
    });
    const fixtureResult = verifyQualificationBundle(fixture.dir);
    expect(fixtureResult.ok).toBe(false);
    expect(hasCode(fixtureResult, REASON_CODES.fixtureReceiptClaimedQualified)).toBe(true);
  });

  test("(d) rejects degraded fallback silently marked healthy", () => {
    const { dir, manifest } = writeBundle();
    updateReceipt(dir, manifest, "receipts/ladder-candidate.json", (receipt) => {
      receipt.degraded = true;
      receipt.fallbackUsed = true;
      receipt.fallbacks = ["onnx-cpu-fallback"];
      receipt.degradedReasons = ["neural reranker unavailable; used CPU fallback"];
      receipt.healthy = true;
    });
    const result = verifyQualificationBundle(dir);

    expect(result.ok).toBe(false);
    expect(hasCode(result, REASON_CODES.degradedFallbackMarkedHealthy)).toBe(true);
  });

  test("(d) rejects hidden role degradation with healthy marker", () => {
    const { dir, manifest } = writeBundle();
    updateReceipt(dir, manifest, "receipts/ladder-b0.json", (receipt) => {
      receipt.degraded = false;
      receipt.healthy = true;
      receipt.canonicalEligible = true;
      receipt.models = {
        ...MODELS,
        embedder: { model: "embed-a", revision: "r1", degraded: true },
      };
    });
    const result = verifyQualificationBundle(dir);

    expect(result.ok).toBe(false);
    expect(hasCode(result, REASON_CODES.degradedFallbackMarkedHealthy)).toBe(true);
  });

  test("(e) rejects mixed model/provider in one paired track", () => {
    const { dir, manifest } = writeBundle();
    updateReceipt(dir, manifest, "receipts/ladder-candidate.json", (receipt) => {
      receipt.provider = "remote-provider-b";
      receipt.models = { ...MODELS, readerModel: "reader-b" };
    });
    const result = verifyQualificationBundle(dir);

    expect(result.ok).toBe(false);
    expect(hasCode(result, REASON_CODES.mixedModelProvider)).toBe(true);
  });

  test("(e) rejects mixed commit digest in one paired track", () => {
    const { dir, manifest } = writeBundle();
    updateReceipt(dir, manifest, "receipts/ladder-candidate.json", (receipt) => {
      receipt.gitCommit = "d".repeat(40);
    });
    const result = verifyQualificationBundle(dir);

    expect(result.ok).toBe(false);
    expect(hasCode(result, REASON_CODES.mixedCommitDigest)).toBe(true);

    const evaluatorMix = writeBundle();
    updateReceipt(
      evaluatorMix.dir,
      evaluatorMix.manifest,
      "receipts/ladder-candidate.json",
      (receipt) => {
        receipt.evaluatorCommit = "e".repeat(40);
      },
    );
    const evaluatorResult = verifyQualificationBundle(evaluatorMix.dir);
    expect(evaluatorResult.ok).toBe(false);
    expect(hasCode(evaluatorResult, REASON_CODES.mixedCommitDigest)).toBe(true);
  });

  test("(f) rejects duplicate and missing query IDs", () => {
    const duplicate = writeBundle();
    updateReceipt(duplicate.dir, duplicate.manifest, "receipts/ladder-candidate.json", (receipt) => {
      receipt.queryIds = ["q-001", "q-001", "q-002", "q-003", "q-004"];
      receipt.queryCount = 5;
    });
    const duplicateResult = verifyQualificationBundle(duplicate.dir);
    expect(duplicateResult.ok).toBe(false);
    expect(hasCode(duplicateResult, REASON_CODES.duplicateQueryId)).toBe(true);

    const missing = writeBundle();
    updateReceipt(missing.dir, missing.manifest, "receipts/ladder-candidate.json", (receipt) => {
      receipt.queryIds = ["q-001", "q-002", "q-003"];
      receipt.queryCount = 3;
    });
    const missingResult = verifyQualificationBundle(missing.dir);
    expect(missingResult.ok).toBe(false);
    expect(hasCode(missingResult, REASON_CODES.missingQueryId)).toBe(true);
  });

  test("(g) rejects stale and mismatched split hashes", () => {
    const stale = writeBundle();
    updateReceipt(stale.dir, stale.manifest, "receipts/ladder-candidate.json", (receipt) => {
      receipt.splitHash = STALE_SPLIT_HASH;
    });
    const staleResult = verifyQualificationBundle(stale.dir);
    expect(staleResult.ok).toBe(false);
    expect(hasCode(staleResult, REASON_CODES.staleSplitHash)).toBe(true);

    const mismatched = writeBundle();
    updateReceipt(
      mismatched.dir,
      mismatched.manifest,
      "receipts/ladder-candidate.json",
      (receipt) => {
        receipt.splitHash = sha256Hex("another-split-v2");
      },
    );
    const mismatchedResult = verifyQualificationBundle(mismatched.dir);
    expect(mismatchedResult.ok).toBe(false);
    expect(hasCode(mismatchedResult, REASON_CODES.splitHashMismatch)).toBe(true);
  });

  test("(h) rejects private URL, private IP and secret leaks in receipts", () => {
    const url = writeBundle();
    updateReceipt(url.dir, url.manifest, "receipts/ladder-candidate.json", (receipt) => {
      receipt.metrics.endpoint = "http://internal.cortex.local:8080/private";
    });
    const urlResult = verifyQualificationBundle(url.dir);
    expect(urlResult.ok).toBe(false);
    expect(hasCode(urlResult, REASON_CODES.privateUrlLeak)).toBe(true);

    const ip = writeBundle();
    updateReceipt(ip.dir, ip.manifest, "receipts/ladder-candidate.json", (receipt) => {
      receipt.metrics.host = "10.0.0.5";
    });
    const ipResult = verifyQualificationBundle(ip.dir);
    expect(ipResult.ok).toBe(false);
    expect(hasCode(ipResult, REASON_CODES.privateIpLeak)).toBe(true);

    const secret = writeBundle();
    updateReceipt(secret.dir, secret.manifest, "receipts/ladder-candidate.json", (receipt) => {
      receipt.metrics.apiKey = "sk-abcdef123456";
    });
    const secretResult = verifyQualificationBundle(secret.dir);
    expect(secretResult.ok).toBe(false);
    expect(hasCode(secretResult, REASON_CODES.secretLeak)).toBe(true);
  });

  test("rejects promoting an unmeasured track to pass", () => {
    const { dir, manifest } = writeBundle({ partial: true });
    updateManifest(dir, manifest, (next) => {
      const row = next.scorecard.find((entry: any) => entry.trackId === "external");
      row.status = "pass";
      row.reason = "promoted without measurement";
    });
    const result = verifyQualificationBundle(dir);

    expect(result.ok).toBe(false);
    expect(hasCode(result, REASON_CODES.unmeasuredTrackPromotedToPass)).toBe(true);
    expect(result.allowedClaims).toEqual([]);
    expect(result.scorecard.find((row) => row.trackId === "external")?.effectiveStatus).toBe(
      "unmeasured",
    );
  });

  test("rejects forged qualified/canonical flags on a partial bundle", () => {
    const { dir, manifest } = writeBundle({ partial: true });
    updateManifest(dir, manifest, (next) => {
      next.qualified = true;
      next.canonicalEligible = true;
    });
    const result = verifyQualificationBundle(dir);

    expect(result.ok).toBe(false);
    expect(hasCode(result, REASON_CODES.forgeQualified)).toBe(true);
    expect(hasCode(result, REASON_CODES.forgeCanonicalEligible)).toBe(true);
  });

  test("rejects manifest hash tampering", () => {
    const { dir, manifest } = writeBundle();
    const tampered = clone(manifest);
    tampered.scorecard[0].reason = "edited after sealing";
    writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(tampered, null, 2)}\n`);
    const result = verifyQualificationBundle(dir);

    expect(result.ok).toBe(false);
    expect(hasCode(result, REASON_CODES.manifestHashMismatch)).toBe(true);
  });
});
