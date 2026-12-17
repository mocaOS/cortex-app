/**
 * CLI handlers for the ecosystem importers, signed deletion certificates,
 * contradiction resolution and the accountable TTL/pin sweep.
 *
 * Seven product-visible commands live here:
 *
 *  - `cortex import-letta <dir>`     → `importLettaMemfsDirectory` (MemFS)
 *  - `cortex import-openclaw <dir>`  → `importOpenClawWikiDirectory` (memory wiki)
 *  - `cortex import-okf <dir>`       → `importOkfDirectory` (OKF v0.2 vault)
 *  - `cortex deletion-cert <id>`     → `issueDeletionCertificate` (+ Markdown)
 *  - `cortex verify-cert <file>`     → `verifyDeletionCertificate` (offline)
 *  - `cortex conflicts [list|resolve]` → `listScopeConflicts` / `resolveScopeConflict`
 *  - `cortex prune`                  → `pruneExpiredRecords` (TTL/pin sweep)
 *
 * Every write goes through the engine's governed gateway (`recordEvidence` /
 * `assertBelief` / `forget` / `approveBelief` / `supersedeEvidence`); this layer
 * only parses flags, validates paths and renders a human summary next to the
 * JSON payload. It reuses the tiny structural context and flag reader from
 * `commands-wave31.ts`, so `commands.ts` stays the single wiring seam and no
 * module imports `commands.ts` back.
 */

import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import {
  importLettaMemfsDirectory,
  importOkfDirectory,
  importOpenClawWikiDirectory,
  issueDeletionCertificate,
  listScopeConflicts,
  pruneExpiredRecords,
  renderDeletionCertificateMarkdown,
  resolveScopeConflict,
  verifyDeletionCertificateOffline,
  type ConflictResolutionAction,
  type SignedDeletionCertificate,
} from "@mocaos/cortex-core";

import {
  createWave31FlagReader,
  type Wave31CliContext,
  type Wave31CommandOutcome,
  type Wave31FlagReader,
} from "./commands-wave31.ts";
import { UsageError } from "./errors.ts";

/** Everything these handlers need: the engine, the signing principal and a scope. */
export type Wave32CliContext = Wave31CliContext;
/** The minimal flag surface (kebab-case normalisation included). */
export type Wave32FlagReader = Wave31FlagReader;
/** Shape `commands.ts` prints/dispatches. */
export type Wave32CommandOutcome = Wave31CommandOutcome;

/** Adapt `parseArgv`'s maps exactly like the Wave 31 seam. */
export const createWave32FlagReader = createWave31FlagReader;

const CONFLICT_ACTIONS: readonly ConflictResolutionAction[] = [
  "accept_winner",
  "retract_both",
];

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function importDirectoryFlag(
  command: string,
  positionals: string[],
  flags: Wave32FlagReader,
): string {
  const raw = positionals.join(" ").trim() || flags.value("dir");
  if (!raw) throw new UsageError(`${command} requires <dir>`);
  const dirPath = resolve(raw);
  if (!isDirectory(dirPath)) {
    throw new UsageError(`${command}: ${dirPath} is not a readable directory`);
  }
  return dirPath;
}

function warningLine(warnings: readonly string[]): string {
  return warnings.length > 0 ? `\nwarnings: ${warnings.join("; ")}` : "";
}

// ---------------------------------------------------------------------------
// cortex import-letta <dir>
// ---------------------------------------------------------------------------

/**
 * `cortex import-letta <dir> [--scope <id>] [--dry-run] [--json]`
 *
 * Each `.md` file becomes immutable signed evidence at `letta://<relPath>`; a
 * replay imports zero duplicates because the evidence id is content-derived.
 */
export async function commandImportLetta(
  ctx: Wave32CliContext,
  positionals: string[],
  flags: Wave32FlagReader,
): Promise<Wave32CommandOutcome> {
  const dirPath = importDirectoryFlag("import-letta", positionals, flags);
  const report = await importLettaMemfsDirectory(ctx.engine, ctx.signer, dirPath, {
    scopeId: flags.value("scope") ?? ctx.scopeId,
    dryRun: flags.boolean("dry-run"),
  });
  const prefix = report.dryRun ? "Dry run: " : "Imported ";
  const head =
    `${prefix}${report.filesScanned} Letta memory files from ${dirPath} into ${report.scopeId}: ` +
    `${report.evidenceImported} evidence`;
  const skipped = report.evidenceSkipped > 0 ? `\n${report.evidenceSkipped} skipped` : "";
  return {
    data: { command: "import-letta", success: true, path: dirPath, ...report },
    text: `${head}${skipped}${warningLine(report.warnings)}`,
  };
}

// ---------------------------------------------------------------------------
// cortex import-openclaw <dir>
// ---------------------------------------------------------------------------

/**
 * `cortex import-openclaw <dir> [--scope <id>] [--dry-run] [--json]`
 *
 * A retracted/deprecated wiki claim writes a permanent value tombstone first, so
 * it can never resurrect and any belief carrying the same text is withdrawn.
 */
export async function commandImportOpenClaw(
  ctx: Wave32CliContext,
  positionals: string[],
  flags: Wave32FlagReader,
): Promise<Wave32CommandOutcome> {
  const dirPath = importDirectoryFlag("import-openclaw", positionals, flags);
  const report = await importOpenClawWikiDirectory(ctx.engine, ctx.signer, dirPath, {
    scopeId: flags.value("scope") ?? ctx.scopeId,
    dryRun: flags.boolean("dry-run"),
  });
  const prefix = report.dryRun ? "Dry run: " : "Imported ";
  const head =
    `${prefix}${report.pagesScanned} OpenClaw wiki pages from ${dirPath} into ${report.scopeId}: ` +
    `${report.evidenceImported} evidence, ${report.beliefsImported} beliefs`;
  const extras: string[] = [];
  if (report.retractedTombstones > 0) {
    extras.push(`${report.retractedTombstones} retracted claims tombstoned`);
  }
  return {
    data: { command: "import-openclaw", success: true, path: dirPath, ...report },
    text: `${head}${extras.length > 0 ? `\n${extras.join(", ")}` : ""}${warningLine(report.warnings)}`,
  };
}

// ---------------------------------------------------------------------------
// cortex import-okf <dir>
// ---------------------------------------------------------------------------

/**
 * `cortex import-okf <dir> [--scope <id>] [--dry-run] [--json]`
 *
 * OKF v0.2 frontmatter maps onto Cortex trust tiers; an export → import roundtrip
 * reproduces the original record text byte-for-byte.
 */
export async function commandImportOkf(
  ctx: Wave32CliContext,
  positionals: string[],
  flags: Wave32FlagReader,
): Promise<Wave32CommandOutcome> {
  const dirPath = importDirectoryFlag("import-okf", positionals, flags);
  const report = await importOkfDirectory(ctx.engine, ctx.signer, dirPath, {
    scopeId: flags.value("scope") ?? ctx.scopeId,
    dryRun: flags.boolean("dry-run"),
  });
  const prefix = report.dryRun ? "Dry run: " : "Imported ";
  const head =
    `${prefix}OKF v0.2 vault from ${dirPath} into ${report.scopeId}: ` +
    `${report.filesScanned} files, ${report.evidenceImported} evidence`;
  const extras: string[] = [];
  if (report.retractedCount > 0) extras.push(`${report.retractedCount} retracted records`);
  if (report.skippedCount > 0) extras.push(`${report.skippedCount} skipped`);
  return {
    data: { command: "import-okf", success: true, path: dirPath, ...report },
    text: `${head}${extras.length > 0 ? `\n${extras.join(", ")}` : ""}${warningLine(report.warnings)}`,
  };
}

// ---------------------------------------------------------------------------
// cortex deletion-cert <tombstoneId>
// ---------------------------------------------------------------------------

/**
 * `cortex deletion-cert <tombstoneId> [--out <file.md>] [--json]`
 *
 * Issues a portable, content-free receipt an auditor can verify offline. The
 * Markdown rendering is printed (or written with `--out`); the JSON envelope
 * always carries the signed certificate.
 */
export function commandDeletionCert(
  ctx: Wave32CliContext,
  positionals: string[],
  flags: Wave32FlagReader,
): Wave32CommandOutcome {
  const tombstoneId = positionals.join(" ").trim() || flags.value("tombstone");
  if (!tombstoneId) throw new UsageError("deletion-cert requires <tombstoneId>");
  const certificate = issueDeletionCertificate(ctx.engine, ctx.signer, { tombstoneId });
  const markdown = renderDeletionCertificateMarkdown(certificate);
  const out = flags.value("out");
  if (out) {
    const outPath = resolve(out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${markdown}\n`, "utf8");
  }
  const head = `Deletion certificate ${certificate.certificateId} for tombstone ${certificate.tombstoneId}`;
  const footer = `verify with: cortex verify-cert <file.json>   (issuer ${certificate.issuerPrincipalId})`;
  return {
    data: {
      command: "deletion-cert",
      success: true,
      tombstoneId: certificate.tombstoneId,
      certificateId: certificate.certificateId,
      certificate,
      markdown,
      ...(out ? { out: resolve(out) } : {}),
    },
    text: `${head}\n\n${markdown}\n\n${footer}`,
  };
}

// ---------------------------------------------------------------------------
// cortex verify-cert <file>
// ---------------------------------------------------------------------------

/** Accept a bare certificate or any JSON envelope that wraps one. */
function coerceCertificate(parsed: unknown, filePath: string): SignedDeletionCertificate {
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  if (!isRecord(parsed)) {
    throw new UsageError(`verify-cert: ${filePath} must contain a JSON certificate object`);
  }
  const candidate = isRecord(parsed["certificate"]) ? parsed["certificate"] : parsed;
  if (typeof candidate["payloadHash"] !== "string" || typeof candidate["signature"] !== "string") {
    throw new UsageError(
      `verify-cert: ${filePath} is not a deletion certificate (payloadHash and signature are required)`,
    );
  }
  return candidate as unknown as SignedDeletionCertificate;
}

/**
 * `cortex verify-cert <file> [--expected-public-key <pemFile>] [--json]`
 *
 * Pure and offline: the certificate still verifies after the tombstone, audit
 * and evidence rows are gone. Exit code 1 when it is not valid.
 */
export function commandVerifyCert(
  _ctx: Wave32CliContext,
  positionals: string[],
  flags: Wave32FlagReader,
): Wave32CommandOutcome {
  const rawFile = positionals.join(" ").trim() || flags.value("file");
  if (!rawFile) throw new UsageError("verify-cert requires <file>");
  const filePath = resolve(rawFile);
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch {
    throw new UsageError(`verify-cert: cannot read ${filePath}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new UsageError(`verify-cert: ${filePath} is not valid JSON`);
  }
  const certificate = coerceCertificate(parsed, filePath);

  const keyFile = flags.value("expected-public-key") ?? flags.value("public-key");
  let expectedPublicKeyPem: string | undefined;
  if (keyFile) {
    try {
      expectedPublicKeyPem = readFileSync(resolve(keyFile), "utf8").trim();
    } catch {
      throw new UsageError(`verify-cert: cannot read public key ${keyFile}`);
    }
  }
  // Verification is pure: it needs no engine and no database at all.
  const result = verifyDeletionCertificateOffline(
    certificate,
    expectedPublicKeyPem !== undefined && expectedPublicKeyPem.length > 0
      ? { expectedPublicKeyPem }
      : undefined,
  );
  const issues = result.errors.map((error) => `${error.code}: ${error.message}`);
  const checkLines = [
    `checks (proofLevel=${result.proofLevel}):`,
    `  envelopeValid: ${result.checks.envelopeValid}`,
    `  certificateSignatureValid: ${result.checks.certificateSignatureValid}`,
    `  tombstoneSignatureValid: ${result.checks.tombstoneSignatureValid}`,
    `  auditEntryHashValid: ${result.checks.auditEntryHashValid}`,
    `  auditEntrySignatureValid: ${result.checks.auditEntrySignatureValid}`,
    `  bindingConsistent: ${result.checks.bindingConsistent}`,
    `  cryptoShredAttested: ${result.checks.cryptoShredAttested}`,
  ];
  const warningLines = result.warnings.map((warning) => `  warning: ${warning}`);
  const text_ = result.ok
    ? [
        `Certificate ${certificate.certificateId} is VALID (tombstone ${certificate.tombstoneId}).`,
        ...checkLines,
        ...warningLines,
      ].join("\n")
    : [
        `Certificate ${certificate.certificateId} is INVALID:`,
        ...result.errors.map((error) => `  - ${error.code}: ${error.message}`),
        ...checkLines,
        ...warningLines,
      ].join("\n");
  return {
    data: {
      command: "verify-cert",
      success: true,
      file: filePath,
      certificateId: certificate.certificateId,
      valid: result.ok,
      proofLevel: result.proofLevel,
      checks: result.checks,
      issues,
      errors: result.errors,
      warnings: result.warnings,
    },
    text: text_,
    ...(result.ok ? {} : { exitCode: 1 }),
  };
}

// ---------------------------------------------------------------------------
// cortex conflicts [list|resolve]
// ---------------------------------------------------------------------------

/**
 * `cortex conflicts [list] [--scope <id>] [--json]`
 *
 * Lists every open contradiction group in one scope with both sides'
 * provenance, verbatim quotes and bi-temporal stamps.
 */
export async function commandConflicts(
  ctx: Wave32CliContext,
  positionals: string[],
  flags: Wave32FlagReader,
): Promise<Wave32CommandOutcome> {
  const sub = (positionals[0] ?? "list").trim().toLowerCase();
  const scopeId = flags.value("scope") ?? ctx.scopeId;

  if (sub === "resolve") {
    const claimKey = flags.value("claim-key");
    if (!claimKey) throw new UsageError("conflicts resolve requires --claim-key <key>");
    const rawAction = (flags.value("action") ?? "accept_winner").trim().toLowerCase();
    if (!CONFLICT_ACTIONS.includes(rawAction as ConflictResolutionAction)) {
      throw new UsageError(`--action must be one of ${CONFLICT_ACTIONS.join(", ")}`);
    }
    const action = rawAction as ConflictResolutionAction;
    const reason = flags.value("reason");
    if (!reason) throw new UsageError("conflicts resolve requires --reason <text>");
    const winner = flags.value("winner") ?? flags.value("winner-belief-id");
    const result = await resolveScopeConflict(ctx.engine, ctx.signer, {
      scopeId,
      claimKey,
      action,
      reason,
      ...(winner ? { winnerBeliefId: winner } : {}),
    });
    const lines = [
      `Resolved ${result.claimKey} in ${result.scopeId} with ${result.action}: ` +
        `${result.retractedBeliefIds.length} beliefs retracted`,
    ];
    if (result.approvedBeliefId) lines.push(`promoted ${result.approvedBeliefId} to accepted`);
    return {
      data: { command: "conflicts", success: true, ...result },
      text: lines.join("\n"),
    };
  }

  if (sub !== "list") {
    throw new UsageError(`unknown conflicts subcommand "${sub}" (try list or resolve)`);
  }
  const conflicts = listScopeConflicts(ctx.engine, scopeId);
  const lines = [`${conflicts.length} open conflicts in ${scopeId}`];
  for (const group of conflicts) {
    const sides = group.candidates.map((candidate) => candidate.standing).join(", ");
    lines.push(`  ${group.claimKey} — ${group.candidates.length} sides (${sides})`);
  }
  return {
    data: { command: "conflicts", action: "list", success: true, scopeId, conflicts },
    text: lines.join("\n"),
  };
}

// ---------------------------------------------------------------------------
// cortex prune
// ---------------------------------------------------------------------------

/**
 * `cortex prune [--scope <id>] [--dry-run] [--now <iso|ms>] [--task-ttl-ms <n>]
 *               [--hard-forget] [--limit <n>] [--json]`
 *
 * Expires evidence past its declared lifetime (audited, re-ingestible by
 * default), forgets expired beliefs and exempts pinned records. `--dry-run`
 * reports the exact decision set while mutating nothing.
 */
export function commandPrune(
  ctx: Wave32CliContext,
  _positionals: string[],
  flags: Wave32FlagReader,
): Wave32CommandOutcome {
  const scopeId = flags.value("scope") ?? ctx.scopeId;
  const rawNow = flags.value("now");
  let now: number | undefined;
  if (rawNow !== undefined) {
    const asNumber = Number(rawNow);
    now = Number.isFinite(asNumber) ? asNumber : Date.parse(rawNow);
    if (!Number.isFinite(now)) {
      throw new UsageError("--now must be an epoch-ms number or an ISO-8601 timestamp");
    }
  }
  const taskTtlMs = flags.integer("task-ttl-ms");
  const limit = flags.integer("limit");
  const report = pruneExpiredRecords(ctx.engine, ctx.signer, {
    scopeId,
    ...(now !== undefined ? { now } : {}),
    dryRun: flags.boolean("dry-run"),
    ...(taskTtlMs !== undefined ? { taskTtlMs: Math.max(0, taskTtlMs) } : {}),
    hardForget: flags.boolean("hard-forget"),
    ...(limit !== undefined ? { limit: Math.max(1, limit) } : {}),
  });
  const prefix = report.dryRun ? "Dry run: " : "Pruned ";
  const evidence = report.dryRun
    ? `${report.expiredEvidenceIds.length} evidence would expire`
    : `${report.prunedEvidenceCount} evidence expired`;
  const beliefs = report.dryRun
    ? `${report.expiredBeliefIds.length} beliefs would expire`
    : `${report.prunedBeliefCount} beliefs forgotten`;
  const lines = [
    `${prefix}scope ${report.scopeId}: ${evidence}, ${beliefs}`,
    `scanned ${report.scannedEvidence} evidence and ${report.scannedBeliefs} beliefs; ` +
      `${report.pinnedSkipped} pinned records skipped`,
  ];
  return {
    data: { command: "prune", success: true, ...report },
    text: lines.join("\n"),
  };
}
