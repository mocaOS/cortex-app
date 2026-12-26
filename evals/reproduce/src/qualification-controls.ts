/**
 * Synthetic qualification-verifier control suite (offline, no network).
 *
 * Builds a valid clean qualification bundle (`cortex/qualification-bundle@1`)
 * plus one mutated bundle per invalid control and exercises
 * `verifyQualificationBundle()` against every one of them. The suite is used by
 * `agent-retrieval.ts --phase qualification` readiness checks and can be
 * imported by external operators or tests.
 *
 * No product bytes are measured here: all bundles are synthetic local controls.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sha256Hex } from "../../credibility/src/manifest.ts";
import {
  REASON_CODES,
  computeQualificationManifestDigest,
  verifyQualificationBundle,
} from "./p62-verifier.ts";

export const VERIFIER_CONTROLS_SCHEMA =
  "cortex/qualification-verifier-controls@1" as const;

export const REQUIRED_VERIFIER_CONTROL_IDS = [
  "missing_receipt",
  "altered_file_hash",
  "mock_receipt_claimed_canonical",
  "degraded_fallback_marked_healthy",
  "mixed_commit_digest",
  "mixed_model_provider",
  "duplicate_query_id",
  "missing_query_id",
  "split_hash_mismatch",
  "stale_split_hash",
  "secret_leak",
  "private_path_leak",
] as const;
export type VerifierControlId = (typeof REQUIRED_VERIFIER_CONTROL_IDS)[number];

export interface VerifierControlOutcome {
  id: VerifierControlId;
  description: string;
  expectedReasonCode: string;
  ok: boolean;
  exitCode: number;
  rejected: boolean;
  expectedReasonPresent: boolean;
  observedReasonCodes: string[];
  allowedClaims: string[];
}

export interface ValidBundleOutcome {
  ok: boolean;
  exitCode: number;
  qualified: boolean;
  canonicalEligible: boolean;
  errors: number;
  warnings: number;
  tracks: number;
  receiptsDeclared: number;
  receiptsVerified: number;
  scorecardRows: number;
  passRows: number;
  allowedClaims: string[];
  blockedClaims: string[];
}

export interface VerifierControlsReport {
  schema: typeof VERIFIER_CONTROLS_SCHEMA;
  validBundle: ValidBundleOutcome;
  controls: VerifierControlOutcome[];
  requiredControlIds: string[];
  missingControlIds: string[];
  allInvalidRejected: boolean;
  allRequiredControlsCovered: boolean;
  ok: boolean;
}

const SPLIT_ID = "standard-ladder-v1";
const SPLIT_HASH = sha256Hex("qualification-control-split-v1");
const STALE_SPLIT_HASH = sha256Hex("qualification-control-split-v0");
const B0_COMMIT = "a".repeat(40);
const CANDIDATE_COMMIT = "b".repeat(40);
const EVALUATOR_COMMIT = "c".repeat(40);
const B0_PACKAGE = sha256Hex("qualification-control-b0-package");
const CANDIDATE_PACKAGE = sha256Hex("qualification-control-candidate-package");
const QUERY_IDS = ["q-001", "q-002", "q-003", "q-004"];
const MODELS = {
  embedder: "embed-a",
  reranker: "rerank-a",
  ingestModel: "ingest-a",
  decomposerModel: "decompose-a",
  readerModel: "reader-a",
  judgeModel: "judge-a",
} as const;

function makeReceipt(
  arm: "B0" | "candidate",
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    schema: "cortex/qualification-receipt@1",
    id: `ladder-${arm === "B0" ? "b0" : "candidate"}`,
    trackId: "ladder",
    suiteId: "tier-ladder",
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
    splitId: SPLIT_ID,
    splitHash: SPLIT_HASH,
    queryIds: [...QUERY_IDS],
    queryCount: QUERY_IDS.length,
    providerErrors: 0,
    publicSafe: true,
    metrics: {
      score: arm === "B0" ? 67.59 : 74.1,
      note: "clean-room local control evaluation",
    },
    reason: "all control queries completed",
    ...overrides,
  };
}

export interface SyntheticQualificationBundle {
  dir: string;
  manifest: Record<string, any>;
}

export function writeSyntheticQualificationBundle(
  dir: string,
): SyntheticQualificationBundle {
  mkdirSync(dir, { recursive: true });
  return writeSyntheticBundle(dir);
}

function writeSyntheticBundle(dir: string): SyntheticBundle {
  mkdirSync(join(dir, "receipts"), { recursive: true });
  const receiptPaths = {
    B0: "receipts/ladder-b0.json",
    candidate: "receipts/ladder-candidate.json",
  } as const;
  const receipts = {
    B0: makeReceipt("B0"),
    candidate: makeReceipt("candidate"),
  };
  for (const arm of ["B0", "candidate"] as const) {
    writeFileSync(
      join(dir, receiptPaths[arm]),
      `${JSON.stringify(receipts[arm], null, 2)}\n`,
    );
  }
  const receiptSerialized = {
    B0: readFileSync(join(dir, receiptPaths.B0), "utf8"),
    candidate: readFileSync(join(dir, receiptPaths.candidate), "utf8"),
  };
  const manifest: Record<string, any> = {
    schema: "cortex/qualification-bundle@1",
    bundleId: "qualification-verifier-control-bundle",
    generatedAt: "2026-12-24T12:00:00.000Z",
    manifestSha256: "",
    publicSafe: true,
    split: {
      id: SPLIT_ID,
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
    tracks: [
      {
        id: "ladder",
        suiteId: "tier-ladder",
        paired: true,
        splitHash: SPLIT_HASH,
        receipts: [
          {
            id: "ladder-b0",
            arm: "B0",
            path: receiptPaths.B0,
            sha256: sha256Hex(receiptSerialized.B0),
          },
          {
            id: "ladder-candidate",
            arm: "candidate",
            path: receiptPaths.candidate,
            sha256: sha256Hex(receiptSerialized.candidate),
          },
        ],
      },
    ],
    scorecard: [
      {
        id: "ladder-a-all-seven",
        claim: "ladder.a.all_seven_gain",
        trackId: "ladder",
        status: "pass",
        reason: "at least 74 and +5 over B0",
      },
    ],
    qualified: true,
    canonicalEligible: true,
  };
  manifest.manifestSha256 = computeQualificationManifestDigest(manifest);
  writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return { dir, manifest };
}

type SyntheticBundle = SyntheticQualificationBundle;

function updateReceipt(
  bundle: SyntheticBundle,
  receiptPath: string,
  mutate: (receipt: Record<string, any>) => void,
): void {
  const full = join(bundle.dir, receiptPath);
  const receipt = JSON.parse(readFileSync(full, "utf8")) as Record<string, any>;
  mutate(receipt);
  const serialized = `${JSON.stringify(receipt, null, 2)}\n`;
  writeFileSync(full, serialized);
  for (const track of bundle.manifest.tracks as Array<Record<string, any>>) {
    for (const decl of track.receipts as Array<Record<string, any>>) {
      if (decl.path === receiptPath) decl.sha256 = sha256Hex(serialized);
    }
  }
  bundle.manifest.manifestSha256 = computeQualificationManifestDigest(
    bundle.manifest,
  );
  writeFileSync(
    join(bundle.dir, "manifest.json"),
    `${JSON.stringify(bundle.manifest, null, 2)}\n`,
  );
}

interface ControlSpec {
  id: VerifierControlId;
  description: string;
  expectedReasonCode: string;
  mutate: (bundle: SyntheticBundle) => void;
}

const CONTROL_SPECS: readonly ControlSpec[] = [
  {
    id: "missing_receipt",
    description: "declared candidate receipt file is missing on disk",
    expectedReasonCode: REASON_CODES.missingSuiteReceipt,
    mutate: (bundle) => {
      unlinkSync(join(bundle.dir, "receipts/ladder-candidate.json"));
    },
  },
  {
    id: "altered_file_hash",
    description: "receipt bytes are altered after the manifest declared SHA-256",
    expectedReasonCode: REASON_CODES.alteredFileHash,
    mutate: (bundle) => {
      const full = join(bundle.dir, "receipts/ladder-candidate.json");
      const raw = readFileSync(full, "utf8").replace(
        "clean-room local control evaluation",
        "tampered local control evaluation",
      );
      writeFileSync(full, raw);
    },
  },
  {
    id: "mock_receipt_claimed_canonical",
    description: "mock receipt is claimed canonical and qualified",
    expectedReasonCode: REASON_CODES.mockReceiptClaimedCanonical,
    mutate: (bundle) => {
      updateReceipt(bundle, "receipts/ladder-candidate.json", (receipt) => {
        receipt.runKind = "mock";
        receipt.canonicalEligible = true;
        receipt.qualified = true;
      });
    },
  },
  {
    id: "degraded_fallback_marked_healthy",
    description: "degraded fallback receipt is marked healthy",
    expectedReasonCode: REASON_CODES.degradedFallbackMarkedHealthy,
    mutate: (bundle) => {
      updateReceipt(bundle, "receipts/ladder-candidate.json", (receipt) => {
        receipt.degraded = true;
        receipt.fallbackUsed = true;
        receipt.fallbacks = ["cpu-fallback"];
        receipt.degradedReasons = ["dedicated reranker unavailable; used CPU fallback"];
        receipt.healthy = true;
      });
    },
  },
  {
    id: "mixed_commit_digest",
    description: "candidate receipt git commit differs from the declared candidate arm",
    expectedReasonCode: REASON_CODES.mixedCommitDigest,
    mutate: (bundle) => {
      updateReceipt(bundle, "receipts/ladder-candidate.json", (receipt) => {
        receipt.gitCommit = "d".repeat(40);
      });
    },
  },
  {
    id: "mixed_model_provider",
    description: "paired track mixes providers and model sets between B0 and candidate",
    expectedReasonCode: REASON_CODES.mixedModelProvider,
    mutate: (bundle) => {
      updateReceipt(bundle, "receipts/ladder-candidate.json", (receipt) => {
        receipt.provider = "remote-provider-b";
        receipt.models = { ...MODELS, readerModel: "reader-b" };
      });
    },
  },
  {
    id: "duplicate_query_id",
    description: "receipt repeats a query ID",
    expectedReasonCode: REASON_CODES.duplicateQueryId,
    mutate: (bundle) => {
      updateReceipt(bundle, "receipts/ladder-candidate.json", (receipt) => {
        receipt.queryIds = ["q-001", "q-001", "q-002", "q-003", "q-004"];
        receipt.queryCount = 5;
      });
    },
  },
  {
    id: "missing_query_id",
    description: "receipt omits a required split query ID",
    expectedReasonCode: REASON_CODES.missingQueryId,
    mutate: (bundle) => {
      updateReceipt(bundle, "receipts/ladder-candidate.json", (receipt) => {
        receipt.queryIds = ["q-001", "q-002", "q-003"];
        receipt.queryCount = 3;
      });
    },
  },
  {
    id: "split_hash_mismatch",
    description: "receipt split hash differs from the manifest split hash",
    expectedReasonCode: REASON_CODES.splitHashMismatch,
    mutate: (bundle) => {
      updateReceipt(bundle, "receipts/ladder-candidate.json", (receipt) => {
        receipt.splitHash = sha256Hex("another-control-split-v2");
      });
    },
  },
  {
    id: "stale_split_hash",
    description: "receipt uses a superseded split hash",
    expectedReasonCode: REASON_CODES.staleSplitHash,
    mutate: (bundle) => {
      updateReceipt(bundle, "receipts/ladder-candidate.json", (receipt) => {
        receipt.splitHash = STALE_SPLIT_HASH;
      });
    },
  },
  {
    id: "secret_leak",
    description: "receipt carries an API key secret",
    expectedReasonCode: REASON_CODES.secretLeak,
    mutate: (bundle) => {
      updateReceipt(bundle, "receipts/ladder-candidate.json", (receipt) => {
        receipt.metrics.apiKey = "sk-abcdef123456";
      });
    },
  },
  {
    id: "private_path_leak",
    description: "receipt carries a local home-directory path",
    expectedReasonCode: REASON_CODES.privatePathLeak,
    mutate: (bundle) => {
      updateReceipt(bundle, "receipts/ladder-candidate.json", (receipt) => {
        receipt.metrics.artifactPath = "/home/operator/private/receipt.json";
      });
    },
  },
];

function reasonCodes(result: { errors: ReadonlyArray<{ code: string }> }): string[] {
  return [...new Set(result.errors.map((issue) => issue.code))].sort();
}

/**
 * Runs the full synthetic verifier control suite. All filesystem writes are
 * confined to a temp directory that is removed before returning.
 */
export function runQualificationVerifierControls(): VerifierControlsReport {
  const root = mkdtempSync(join(tmpdir(), "cortex-qualification-controls-"));
  try {
    const validDir = join(root, "valid");
    mkdirSync(validDir, { recursive: true });
    writeSyntheticBundle(validDir);
    const validResult = verifyQualificationBundle(validDir);
    const validBundle: ValidBundleOutcome = {
      ok: validResult.ok,
      exitCode: validResult.exitCode,
      qualified: validResult.summary.qualified,
      canonicalEligible: validResult.summary.canonicalEligible,
      errors: validResult.errors.length,
      warnings: validResult.warnings.length,
      tracks: validResult.summary.tracks,
      receiptsDeclared: validResult.summary.receiptsDeclared,
      receiptsVerified: validResult.summary.receiptsVerified,
      scorecardRows: validResult.summary.scorecardRows,
      passRows: validResult.summary.passRows,
      allowedClaims: validResult.allowedClaims,
      blockedClaims: validResult.blockedClaims,
    };

    const controls: VerifierControlOutcome[] = CONTROL_SPECS.map((spec) => {
      const dir = join(root, spec.id);
      mkdirSync(dir, { recursive: true });
      const bundle = writeSyntheticBundle(dir);
      spec.mutate(bundle);
      const result = verifyQualificationBundle(dir);
      const codes = reasonCodes(result);
      const expectedReasonPresent = codes.includes(spec.expectedReasonCode);
      return {
        id: spec.id,
        description: spec.description,
        expectedReasonCode: spec.expectedReasonCode,
        ok: result.ok,
        exitCode: result.exitCode,
        rejected: !result.ok && result.exitCode === 1 && expectedReasonPresent,
        expectedReasonPresent,
        observedReasonCodes: codes,
        allowedClaims: result.allowedClaims,
      };
    });

    const presentIds = new Set(controls.map((control) => control.id));
    const missingControlIds = REQUIRED_VERIFIER_CONTROL_IDS.filter(
      (id) => !presentIds.has(id),
    );
    const allInvalidRejected = controls.every(
      (control) => control.rejected && control.allowedClaims.length === 0,
    );
    const allRequiredControlsCovered = missingControlIds.length === 0;
    const validCleanAccepted =
      validResult.ok &&
      validResult.exitCode === 0 &&
      validResult.errors.length === 0 &&
      validResult.summary.qualified === true &&
      validResult.summary.canonicalEligible === true &&
      validResult.allowedClaims.length > 0;

    return {
      schema: VERIFIER_CONTROLS_SCHEMA,
      validBundle,
      controls,
      requiredControlIds: [...REQUIRED_VERIFIER_CONTROL_IDS],
      missingControlIds,
      allInvalidRejected,
      allRequiredControlsCovered,
      ok: validCleanAccepted && allInvalidRejected && allRequiredControlsCovered,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** Backwards-friendly alias used by external operators and tests. */
export const runVerifierControls = runQualificationVerifierControls;
