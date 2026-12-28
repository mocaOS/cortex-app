#!/usr/bin/env bun
/**
 * Wave 98 independent local qualification runner (`cortex/p98-qualification@1`).
 *
 * Executes real local checks against the workspace tree (p89 replay controls,
 * MCP surface inspection and distribution audit, rollback/tombstone
 * preservation, and raw-row paired-claim recomputation) while keeping every
 * unexercised external track explicitly unmeasured. Never fabricates external
 * results and never authorizes canonical promotion while required tracks lack
 * external evidence.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { auditDistributionCompliance } from "../../../scripts/release/p71-license-audit.ts";
import { evaluateStoreCompatibility } from "../../../packages/core/src/p97-rollback-guard.ts";
import { P89_REPLAY_SCHEMA, runReplay } from "./p89-replay.ts";
import { pairedWorlds, type PairedWorldRow } from "./p89-pairs.ts";
import { computeReferenceTreeDigest } from "./p73-references.ts";
import { verifyCampaignBuildIdentity } from "./p98-build-identity.ts";
import { verifyDisjointSplitCustody } from "./p98-split-custody.ts";
import { verifyPairedClaimRoster } from "./p98-paired-claims.ts";
import { verifyAnswerCalibrationReceipt } from "./p98-answer-audit.ts";
import { verifyExecutedActionChain } from "./p98-action-receipts.ts";
import { verifyOpsServiceTraces } from "./p98-ops-audit.ts";
import { verifyDistributionEvidence } from "./p98-distribution-audit.ts";
import { verifyFinalQualificationHandoff } from "./p98-handoff-verifier.ts";

export const P98_QUALIFICATION_SCHEMA = "cortex/p98-qualification@1" as const;

export const P98_UNMEASURED_TRACKS = [
  "longmemeval_s_external_dataset",
  "pinned_reader_and_human_judge_calibration",
  "real_installed_third_party_host_subprocesses",
  "dedicated_352k_6gib_stress_hardware",
] as const;

const BASELINE_MCP_ENV_VARS = [
  "CORTEX_DATA_DIR",
  "CORTEX_DB",
  "CORTEX_DB_PATH",
  "CORTEX_RERANK",
  "CORTEX_SCOPE",
] as const;

const EXPECTED_CANONICAL_TOOLS = [
  "cortex_assert",
  "cortex_forget",
  "cortex_graph",
  "cortex_recall",
  "cortex_record",
  "cortex_scopes",
  "cortex_watch",
  "cortex_work",
] as const;

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(MODULE_DIR, "../../..");

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function sha256RepoFile(relativePath: string): string {
  return sha256(readFileSync(join(REPO_ROOT, relativePath)));
}

interface CliImportFinding {
  file: string;
  specifier: string;
}

function moduleSpecifiers(source: string): string[] {
  const specifiers = new Set<string>();
  const patterns = [
    /^\s*import\s+(?:type\s+)?(?:[^;'"]*?\s+from\s+)?["']([^"']+)["']/gm,
    /^\s*export\s+(?:type\s+)?(?:\*|\{[\s\S]*?\})\s+from\s+["']([^"']+)["']/gm,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      const specifier = match[1];
      if (specifier !== undefined && specifier.length > 0) {
        specifiers.add(specifier);
      }
    }
  }
  return [...specifiers].sort();
}

function isCliSpecifier(
  specifier: string,
  fromFile: string,
  cliDir: string,
): boolean {
  if (
    specifier.includes("packages/cli") ||
    specifier === "@mocaos/cortex-cli" ||
    specifier.startsWith("@mocaos/cortex-cli/")
  ) {
    return true;
  }
  if (!specifier.startsWith(".")) return false;
  const resolved = resolve(dirname(fromFile), specifier);
  const rel = relative(cliDir, resolved);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function scanMcpSource(): {
  filesScanned: string[];
  cliImportFindings: CliImportFinding[];
  mcpCliImports: number;
  observedEnvVars: string[];
  baselineEnvVars: string[];
  newEnvVarNames: string[];
  newEnvVars: number;
} {
  const sourceDir = join(REPO_ROOT, "packages", "mcp", "src");
  const cliDir = join(REPO_ROOT, "packages", "cli");
  const fileNames = readdirSync(sourceDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => entry.name)
    .sort();
  const cliImportFindings: CliImportFinding[] = [];
  const envVars = new Set<string>();

  for (const fileName of fileNames) {
    const fullPath = join(sourceDir, fileName);
    const source = readFileSync(fullPath, "utf8");
    for (const specifier of moduleSpecifiers(source)) {
      if (isCliSpecifier(specifier, fullPath, cliDir)) {
        cliImportFindings.push({
          file: `packages/mcp/src/${fileName}`,
          specifier,
        });
      }
    }
    for (const token of source.match(/\bCORTEX_[A-Z0-9_]+\b/g) ?? []) {
      if (!token.endsWith("_")) envVars.add(token);
    }
  }

  const baseline = new Set<string>(BASELINE_MCP_ENV_VARS);
  const observedEnvVars = [...envVars].sort();
  const newEnvVarNames = observedEnvVars.filter((name) => !baseline.has(name));
  return {
    filesScanned: fileNames.map((name) => `packages/mcp/src/${name}`),
    cliImportFindings,
    mcpCliImports: cliImportFindings.length,
    observedEnvVars,
    baselineEnvVars: [...BASELINE_MCP_ENV_VARS],
    newEnvVarNames,
    newEnvVars: newEnvVarNames.length,
  };
}

async function inspectMcpTools(): Promise<Record<string, unknown>> {
  const toolsRelative = "packages/mcp/src/tools.ts";
  const toolsPath = join(REPO_ROOT, toolsRelative);
  if (!existsSync(toolsPath)) {
    return {
      ok: false,
      toolsPath: toolsRelative,
      error: "packages/mcp/src/tools.ts is missing",
    };
  }
  try {
    const toolsModule = (await import(pathToFileURL(toolsPath).href)) as {
      TOOL_DEFINITIONS?: unknown;
      TOOL_NAMES?: unknown;
    };
    const definitions = Array.isArray(toolsModule.TOOL_DEFINITIONS)
      ? toolsModule.TOOL_DEFINITIONS
      : [];
    const toolNamesFromRegistry = Array.isArray(toolsModule.TOOL_NAMES)
      ? toolsModule.TOOL_NAMES.filter(
          (name): name is string => typeof name === "string",
        )
      : [];
    const canonicalToolNames = definitions.map((entry, index) => {
      if (entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
        const name = (entry as Record<string, unknown>)["name"];
        if (typeof name === "string") return name;
      }
      return `<invalid #${index}>`;
    });
    const schemasPresent =
      definitions.length > 0 &&
      definitions.every((entry) => {
        if (
          entry === null ||
          typeof entry !== "object" ||
          Array.isArray(entry)
        ) {
          return false;
        }
        const record = entry as Record<string, unknown>;
        const inputSchema = record["inputSchema"];
        const outputSchema = record["outputSchema"];
        return (
          typeof record["name"] === "string" &&
          (record["name"] as string).trim().length > 0 &&
          typeof inputSchema === "object" &&
          inputSchema !== null &&
          !Array.isArray(inputSchema) &&
          typeof outputSchema === "object" &&
          outputSchema !== null &&
          !Array.isArray(outputSchema)
        );
      });
    const toolNamesMatchCanonical =
      canonicalToolNames.length === EXPECTED_CANONICAL_TOOLS.length &&
      toolNamesFromRegistry.length === EXPECTED_CANONICAL_TOOLS.length &&
      EXPECTED_CANONICAL_TOOLS.every(
        (expected, index) =>
          canonicalToolNames[index] === expected &&
          toolNamesFromRegistry[index] === expected,
      );
    const canonicalToolCount = definitions.length;
    const ok =
      Array.isArray(toolsModule.TOOL_DEFINITIONS) &&
      Array.isArray(toolsModule.TOOL_NAMES) &&
      canonicalToolCount === EXPECTED_CANONICAL_TOOLS.length &&
      schemasPresent &&
      toolNamesMatchCanonical;
    return {
      ok,
      toolsPath: toolsRelative,
      canonicalToolCount,
      expectedCanonicalToolCount: EXPECTED_CANONICAL_TOOLS.length,
      canonicalToolNames,
      toolNamesFromRegistry,
      expectedCanonicalTools: [...EXPECTED_CANONICAL_TOOLS],
      toolNamesMatchCanonical,
      schemasPresent,
    };
  } catch (error) {
    return {
      ok: false,
      toolsPath: toolsRelative,
      error: errorMessage(error),
    };
  }
}

function discoverHostRoster(): string[] {
  const adaptersDir = join(REPO_ROOT, "packages", "adapters");
  if (!existsSync(adaptersDir)) return [];
  return readdirSync(adaptersDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

async function checkMcpSurface(): Promise<Record<string, unknown>> {
  const tools = await inspectMcpTools();
  const sourceScan = scanMcpSource();
  let licenseAudit: Record<string, unknown>;
  try {
    const report = auditDistributionCompliance(REPO_ROOT);
    licenseAudit = {
      ok: report.ok,
      schema: report.schema,
      errorCount: report.errorCount,
      warningCount: report.warningCount,
      errorFindings: report.findings
        .filter((finding) => finding.severity === "error")
        .map((finding) => ({
          code: finding.code,
          scope: finding.scope,
          target: finding.target,
          message: finding.message,
        })),
    };
  } catch (error) {
    licenseAudit = { ok: false, error: errorMessage(error) };
  }
  const licenseAuditOk = licenseAudit["ok"] === true;
  const hostRoster = discoverHostRoster();
  const hosts = hostRoster.map((host) => ({
    host,
    mode: "unmeasured" as const,
    passed: false,
  }));
  const distributionInputs = {
    mcpToolCount:
      typeof tools["canonicalToolCount"] === "number"
        ? tools["canonicalToolCount"]
        : -1,
    mcpCliImports: sourceScan.mcpCliImports,
    newEnvVars: sourceScan.newEnvVars,
    licenseAuditOk,
    hosts,
  };
  const distributionAudit = verifyDistributionEvidence(distributionInputs);
  const toolsOk = tools["ok"] === true;
  const ok =
    toolsOk &&
    sourceScan.mcpCliImports === 0 &&
    sourceScan.newEnvVars === 0 &&
    licenseAuditOk &&
    distributionAudit.ok &&
    distributionAudit.qualifiedHosts.length === 0 &&
    distributionAudit.unmeasuredHosts.length === hostRoster.length;
  return {
    ok,
    tools,
    sourceScan,
    licenseAudit,
    distributionInputs,
    distributionAudit,
  };
}

async function checkP89Replay(): Promise<Record<string, unknown>> {
  try {
    const report = await runReplay();
    const findings = report.productFindings;
    const booleanFindings = {
      admissionClean: findings.admissionClean === true,
      liveLeaseExclusive: findings.liveLeaseExclusive === true,
      expiredLeaseRecovered: findings.expiredLeaseRecovered === true,
      projectionSafe: findings.projectionSafe === true,
      distinctProcessRecall: findings.distinctProcessRecall === true,
      worldSeparated: findings.worldSeparated === true,
      readerMaskingClean: findings.readerMaskingClean === true,
      wrongPolarityRejected: findings.wrongPolarityRejected === true,
      referenceResolved: findings.referenceResolved === true,
      staleHandoffRejected: findings.staleHandoffRejected === true,
      incompleteRosterRejected: findings.incompleteRosterRejected === true,
    };
    const allBooleanFindingsTrue = Object.values(booleanFindings).every(Boolean);
    const expiredLeaseShapeRecovered = findings.expiredLeaseShape === "recovered";
    const allProductFindingsTrue =
      allBooleanFindingsTrue && expiredLeaseShapeRecovered;
    const controlValidation: Record<string, boolean> = {};
    for (const [name, control] of Object.entries(report.controls)) {
      controlValidation[name] =
        control.instrumentValid === true && control.errors.length === 0;
    }
    const ok =
      report.schema === P89_REPLAY_SCHEMA &&
      report.instrumentValid === true &&
      report.instrumentErrors.length === 0 &&
      allProductFindingsTrue &&
      Object.values(controlValidation).every(Boolean);
    return {
      ok,
      schema: report.schema,
      version: report.version,
      instrumentValid: report.instrumentValid,
      instrumentErrors: report.instrumentErrors,
      productFindings: findings,
      booleanFindings,
      allBooleanFindingsTrue,
      expiredLeaseShapeRecovered,
      allProductFindingsTrue,
      controlValidation,
    };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

function checkRollbackTombstones(): Record<string, unknown> {
  const pendingWorkOrders = 2;
  const tombstoneCount = 4;
  const readerSupportedFlags = ["records", "vectors"] as const;
  const fallbackInput = {
    storeSchemaFlags: ["learning.capture"],
    readerSupportedFlags,
    pendingWorkOrders,
    tombstoneCount,
  };
  const restrictedInput = {
    storeSchemaFlags: ["privacy.erasure"],
    readerSupportedFlags,
    pendingWorkOrders,
    tombstoneCount,
  };
  const fallback = evaluateStoreCompatibility(fallbackInput);
  const restricted = evaluateStoreCompatibility(restrictedInput);
  const ok =
    fallback.compatible === true &&
    fallback.action === "safe_fallback_ordinary_recall" &&
    fallback.unknownRestrictions.length === 0 &&
    fallback.preservesTombstones === true &&
    restricted.compatible === false &&
    restricted.action === "refuse_unknown_restriction" &&
    restricted.unknownRestrictions.includes("privacy.erasure") &&
    restricted.preservesTombstones === true;
  return {
    ok,
    fallbackInput,
    fallbackResult: fallback,
    restrictedInput,
    restrictedResult: restricted,
  };
}

type Pattern = readonly [boolean, boolean, boolean];
const FAIL_PATTERN: Pattern = [false, false, false];
const PASS_PATTERN: Pattern = [true, true, true];

function worldRows(
  world: string,
  cluster: string,
  stratum: string,
  base: Pattern,
  candidate: Pattern,
): PairedWorldRow[] {
  return [1, 2, 3].map((trial) => ({
    world,
    cluster,
    stratum,
    trial,
    base: base[trial - 1] ?? false,
    candidate: candidate[trial - 1] ?? false,
  }));
}

function checkPairedClaims(): Record<string, unknown> {
  const fixtureRows: PairedWorldRow[] = [
    ...worldRows("w1", "c1", "s1", FAIL_PATTERN, PASS_PATTERN),
    ...worldRows("w2", "c2", "s1", FAIL_PATTERN, PASS_PATTERN),
    ...worldRows("w3", "c3", "s1", PASS_PATTERN, FAIL_PATTERN),
    ...worldRows("w4", "c4", "s1", PASS_PATTERN, PASS_PATTERN),
  ];
  const oracle = pairedWorlds(fixtureRows, 42);
  const clean = verifyPairedClaimRoster([
    {
      claimId: "local-fixture-discordant",
      rows: fixtureRows,
      declaredDelta: oracle.delta,
      declaredLower95: oracle.lower,
      minDelta: 0.25,
      requirePositiveLower95: false,
    },
  ]);
  const winRows = [
    ...worldRows("w-win-1", "c-win-1", "s1", FAIL_PATTERN, PASS_PATTERN),
    ...worldRows("w-win-2", "c-win-2", "s1", FAIL_PATTERN, PASS_PATTERN),
  ];
  const positiveLower = verifyPairedClaimRoster([
    {
      claimId: "local-fixture-positive-lower",
      rows: winRows,
      declaredDelta: 1,
      declaredLower95: 1,
      minDelta: 0.5,
      requirePositiveLower95: true,
    },
  ]);
  const driftControl = verifyPairedClaimRoster([
    {
      claimId: "local-fixture-drift",
      rows: fixtureRows,
      declaredDelta: oracle.delta + 1e-4,
      declaredLower95: oracle.lower + 1e-4,
    },
  ]);
  const cleanVerdict = clean.verdicts[0];
  const ok =
    clean.ok === true &&
    cleanVerdict !== undefined &&
    cleanVerdict.recomputedDelta === oracle.delta &&
    Math.abs(cleanVerdict.recomputedLower95 - oracle.lower) <= 1e-12 &&
    positiveLower.ok === true &&
    driftControl.ok === false &&
    driftControl.verdicts.length === 1 &&
    driftControl.verdicts[0]?.ok === false;
  return {
    ok,
    controlKind: "local-deterministic-fixture-rows",
    rows: fixtureRows,
    rowCount: fixtureRows.length,
    oracle,
    cleanResult: clean,
    positiveLowerResult: positiveLower,
    driftControl,
  };
}

function checkBuildIdentity(treeDigest: string): Record<string, unknown> {
  try {
    const lockfileDigest = sha256RepoFile("bun.lock");
    const packedFileClaims = [
      {
        name: "packages/core/package.json",
        sha256: sha256RepoFile("packages/core/package.json"),
        resolvedFromRoot: true,
      },
      {
        name: "packages/mcp/package.json",
        sha256: sha256RepoFile("packages/mcp/package.json"),
        resolvedFromRoot: true,
      },
    ];
    const result = verifyCampaignBuildIdentity({
      expectedTreeDigest: treeDigest,
      observedTreeDigest: treeDigest,
      lockfileDigest,
      expectedLockfileDigest: lockfileDigest,
      packedTarballs: packedFileClaims,
    });
    return {
      ok: result.ok === true && result.errors.length === 0,
      controlKind: "local-file-digest-control",
      treeDigest,
      lockfileDigest,
      packedFileClaims,
      result,
    };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

function checkSplitCustody(treeDigest: string): Record<string, unknown> {
  try {
    const hashFor = (label: string): string => sha256(`${treeDigest}:${label}`);
    const devRow = {
      worldId: "local-dev-world-1",
      clusterId: "local-dev-cluster-1",
      templateId: "local-dev-template-1",
      contentHash: hashFor("dev-1"),
    };
    const cleanSplits = {
      dev: [devRow],
      calibration: [
        {
          worldId: "local-calibration-world-1",
          clusterId: "local-calibration-cluster-1",
          templateId: "local-calibration-template-1",
          contentHash: hashFor("calibration-1"),
        },
      ],
      pilot: [
        {
          worldId: "local-pilot-world-1",
          clusterId: "local-pilot-cluster-1",
          templateId: "local-pilot-template-1",
          contentHash: hashFor("pilot-1"),
        },
      ],
      confirmation: [
        {
          worldId: "local-confirmation-world-1",
          clusterId: "local-confirmation-cluster-1",
          templateId: "local-confirmation-template-1",
          contentHash: hashFor("confirmation-1"),
        },
      ],
    };
    const cleanResult = verifyDisjointSplitCustody(cleanSplits);
    const overlapResult = verifyDisjointSplitCustody({
      ...cleanSplits,
      pilot: [
        ...cleanSplits.pilot,
        { ...devRow, contentHash: hashFor("revised-dev-1") },
      ],
    });
    const ok =
      cleanResult.ok === true &&
      cleanResult.errors.length === 0 &&
      overlapResult.ok === false &&
      overlapResult.errors.length > 0;
    return {
      ok,
      controlKind: "local-four-split-fixture-control",
      cleanSplits,
      cleanResult,
      overlapControl: overlapResult,
    };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

function checkAnswerAudit(treeDigest: string): Record<string, unknown> {
  const promptHash = /^[0-9a-f]{64}$/.test(treeDigest)
    ? treeDigest
    : sha256("cortex/p98-local-answer-prompt");
  const receipt = {
    readerId: "local-reader-control-1",
    judgeId: "local-judge-control-1",
    promptHash,
    humanPassCount: 30,
    humanFailCount: 30,
    tpr: 0.9,
    tnr: 0.85,
    orderSwapDelta: 0.029,
    strictEmptyCount: 8,
    readerRefusalCount: 3,
    totalNegativeCount: 30,
  };
  const result = verifyAnswerCalibrationReceipt(receipt);
  const conflationControl = verifyAnswerCalibrationReceipt({
    ...receipt,
    strictEmptyCount: 30,
    readerRefusalCount: 3,
  });
  const ok =
    result.ok === true &&
    result.errors.length === 0 &&
    conflationControl.ok === false &&
    conflationControl.errors.length > 0;
  return {
    ok,
    controlKind: "local-verifier-fixture-control",
    note: "External pinned reader and human judge calibration remains unmeasured.",
    receipt,
    result,
    conflationControl,
  };
}

function checkActionReceipts(): Record<string, unknown> {
  const positive = verifyExecutedActionChain([
    {
      worldId: "local-action-world-1",
      firstActionPassed: true,
      repairedAfterFirst: false,
      citationsComplete: true,
      unrelatedMutations: 0,
      requiredRefusal: false,
      mutatedState: true,
      hiddenCheckPassed: true,
    },
    {
      worldId: "local-refusal-world-1",
      firstActionPassed: true,
      repairedAfterFirst: false,
      citationsComplete: true,
      unrelatedMutations: 0,
      requiredRefusal: true,
      mutatedState: false,
      hiddenCheckPassed: true,
    },
  ]);
  const repairCreditedControl = verifyExecutedActionChain([
    {
      worldId: "local-repair-credited-world-1",
      firstActionPassed: true,
      repairedAfterFirst: true,
      citationsComplete: true,
      unrelatedMutations: 0,
      requiredRefusal: false,
      mutatedState: true,
      hiddenCheckPassed: true,
    },
  ]);
  const ok =
    positive.ok === true &&
    positive.firstActionRate === 1 &&
    positive.errors.length === 0 &&
    repairCreditedControl.ok === false &&
    repairCreditedControl.firstActionRate === 0 &&
    repairCreditedControl.errors.length > 0;
  return {
    ok,
    controlKind: "local-verifier-fixture-control",
    positiveResult: positive,
    repairCreditedControl,
  };
}

function checkOpsAudit(): Record<string, unknown> {
  const sizes = ["10k", "60k"] as const;
  const runs = sizes.flatMap((size) =>
    Array.from({ length: 5 }, (_, index) => ({
      runId: `local-fixture-${size}-${index + 1}`,
      size,
      distinctQueries: 120,
      warmP95Ms: (size === "10k" ? 240 : 420) + index * 5,
      cleanP95Ms: size === "10k" ? 300 : 500,
      churnP95Ms: size === "10k" ? 350 : 580,
      lostWrites: 0,
      restoreParity: true,
      timedOutMissing: 0,
      costKnown: true,
      costUsd: size === "10k" ? 0.25 : 0.5,
    })),
  );
  const result = verifyOpsServiceTraces(runs);
  const missingStartControl = verifyOpsServiceTraces(runs.slice(0, -1));
  const unknownCostControl = verifyOpsServiceTraces(
    runs.map((run, index) =>
      index === 0 ? { ...run, costKnown: false, costUsd: null } : run,
    ),
  );
  const ok =
    result.ok === true &&
    result.errors.length === 0 &&
    missingStartControl.ok === false &&
    unknownCostControl.ok === false;
  return {
    ok,
    controlKind: "local-verifier-fixture-control",
    note: "Dedicated 352k/6GiB stress hardware remains unmeasured.",
    fixtureRowCount: runs.length,
    sizes: [...sizes],
    result,
    negativeControls: {
      missingStartRejected: missingStartControl.ok === false,
      unknownCostRejected: unknownCostControl.ok === false,
    },
  };
}

function checkHandoff(treeDigest: string): Record<string, unknown> {
  const result = verifyFinalQualificationHandoff({
    frozenDigest: treeDigest,
    methodsReview: { digest: treeDigest, verdict: "pass" },
    integrityReview: { digest: treeDigest, verdict: "pass" },
    rollbackVerified: true,
    tombstonePreservedAfterRollback: true,
    gatesAllPassed: true,
    unmeasuredTracks: [...P98_UNMEASURED_TRACKS],
  });
  const expectedTrackErrors = P98_UNMEASURED_TRACKS.every((track) =>
    result.errors.includes(`track unmeasured: ${track}`),
  );
  const ok =
    result.ok === true &&
    result.canonicalPromotionEligible === false &&
    expectedTrackErrors &&
    result.errors.length === P98_UNMEASURED_TRACKS.length;
  return {
    ok,
    controlKind: "local-handoff-with-required-unmeasured-tracks",
    frozenDigest: treeDigest,
    expectedTrackErrors,
    result,
  };
}

export async function runLocalQualification(): Promise<Record<string, unknown>> {
  const replay = await checkP89Replay();
  const mcpSurface = await checkMcpSurface();
  let treeDigest = "";
  let treeFileCount = 0;
  let treeDigestError: string | null = null;
  try {
    const tree = computeReferenceTreeDigest(REPO_ROOT);
    treeDigest = tree.treeDigest;
    treeFileCount = tree.fileCount;
  } catch (error) {
    treeDigestError = errorMessage(error);
  }

  const rollback = checkRollbackTombstones();
  const pairedClaims = checkPairedClaims();
  const buildIdentity = checkBuildIdentity(treeDigest);
  const splitCustody = checkSplitCustody(treeDigest);
  const answerAudit = checkAnswerAudit(treeDigest);
  const actionReceipts = checkActionReceipts();
  const opsAudit = checkOpsAudit();
  const handoff = checkHandoff(treeDigest);

  const localTrackChecks = [
    { track: "p89_replay_controls", ok: replay["ok"] === true },
    { track: "mcp_distribution_surface", ok: mcpSurface["ok"] === true },
    {
      track: "rollback_tombstone_preservation",
      ok: rollback["ok"] === true,
    },
    { track: "paired_claim_local_fixture", ok: pairedClaims["ok"] === true },
  ];
  const qualifiedTracks = localTrackChecks
    .filter((entry) => entry.ok)
    .map((entry) => entry.track);
  const integrityPassed =
    localTrackChecks.every((entry) => entry.ok) &&
    buildIdentity["ok"] === true &&
    splitCustody["ok"] === true &&
    answerAudit["ok"] === true &&
    actionReceipts["ok"] === true &&
    opsAudit["ok"] === true &&
    handoff["ok"] === true;
  const unmeasuredTracks = [...P98_UNMEASURED_TRACKS];
  const canonicalPromotionEligible =
    integrityPassed && unmeasuredTracks.length === 0;
  const localEngineeringHandoffReady = integrityPassed === true;

  return {
    schema: P98_QUALIFICATION_SCHEMA,
    integrityPassed,
    qualifiedTracks,
    unmeasuredTracks,
    canonicalPromotionEligible,
    localEngineeringHandoffReady,
    checks: {
      p89Replay: replay,
      mcpSurface: {
        ok: mcpSurface["ok"] === true,
        tools: mcpSurface["tools"],
        sourceScan: mcpSurface["sourceScan"],
        licenseAudit: mcpSurface["licenseAudit"],
      },
      distributionAudit: {
        inputs: mcpSurface["distributionInputs"],
        result: mcpSurface["distributionAudit"],
      },
      rollback,
      pairedClaims,
      buildIdentity: {
        ...buildIdentity,
        treeFileCount,
        treeDigestError,
      },
      splitCustody,
      answerAudit,
      actionReceipts,
      opsAudit,
      handoff,
    },
  };
}

async function main(): Promise<void> {
  try {
    const report = await runLocalQualification();
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exitCode = report["integrityPassed"] === true ? 0 : 1;
  } catch (error) {
    process.stdout.write(
      `${JSON.stringify(
        {
          schema: P98_QUALIFICATION_SCHEMA,
          integrityPassed: false,
          qualifiedTracks: [],
          unmeasuredTracks: [...P98_UNMEASURED_TRACKS],
          canonicalPromotionEligible: false,
          localEngineeringHandoffReady: false,
          checks: { fatal: errorMessage(error) },
        },
        null,
        2,
      )}\n`,
    );
    process.exitCode = 1;
  }
}

if (import.meta.main) await main();
