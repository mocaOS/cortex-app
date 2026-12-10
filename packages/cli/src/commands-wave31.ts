/**
 * Wave 31 Slice E — CLI handlers for the Wave 30 lossless importers and the
 * compiled, traceable `SKILL.md` exporter.
 *
 * Three product-visible commands live here:
 *
 *  - `cortex import-cogx <dir>`  → `importCogxDirectory` (COGX 0.1 / 0.2)
 *  - `cortex import-mem0 <file>` → `importMem0Export` (Mem0 export / history)
 *  - `cortex compile-skill ...`  → `compileSkillFromGraph` (+ `--out`, `--check`)
 *
 * The module deliberately carries its own tiny context/flag interfaces instead
 * of importing `commands.ts`, so Wave 2 can wire the handlers into
 * `commands.ts` without a cycle: `CliContext` satisfies `Wave31CliContext` once
 * its `identity` is passed as `signer`, and `ParsedInvocation` satisfies the
 * flag reader through `createWave31FlagReader(invocation.flags,
 * invocation.booleans)`.
 *
 * Every write still goes through the engine's governed gateway
 * (`recordEvidence` / `assertBelief` / `forget`); this layer only parses flags,
 * validates paths and renders a human summary next to the JSON payload.
 */

import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import {
  checkCompiledSkillFreshness,
  compileSkillFromGraph,
  importCogxDirectory,
  importMem0Export,
  SKILL_CATEGORIES,
  type CompiledSkillArtifact,
  type CompiledSkillFreshness,
  type CortexEngine,
  type CogxImportReport,
  type Mem0ExportBundle,
  type Mem0ImportReport,
  type PrincipalKeypair,
  type SkillCategory,
} from "@mocaos/cortex-core";

import { UsageError } from "./errors.ts";

// ---------------------------------------------------------------------------
// Context, flags and outcome — the structural seam into `commands.ts`
// ---------------------------------------------------------------------------

/**
 * Everything a Wave 31 handler needs from the CLI context.
 *
 * `commands.ts` calls these handlers as
 * `commandImportCogx({ engine: ctx.engine, signer: ctx.identity, scopeId: ctx.scopeId }, …)`.
 */
export interface Wave31CliContext {
  engine: CortexEngine;
  /** Signer keypair for every governed write (`CliContext.identity`). */
  signer: PrincipalKeypair;
  /** Scope used when the invocation carries no `--scope`. */
  scopeId: string;
  env?: Record<string, string | undefined>;
}

/** Plain values a flag may resolve to, matching `ParsedInvocation.flags`. */
export type Wave31FlagSource =
  | Map<string, string[]>
  | Readonly<Record<string, string | readonly string[] | undefined>>;

/**
 * The minimal flag surface the handlers use.
 *
 * `parseArgv` already normalizes names to kebab-case; the reader re-normalizes
 * so `--claimKey` and `--claim-key` are the same flag, exactly like
 * `commands.ts`.
 */
export interface Wave31FlagReader {
  /** Last value of a single-valued flag. */
  value(name: string): string | undefined;
  /** Every value of a repeatable flag, in order. */
  values(name: string): string[];
  /** True for a bare boolean flag (`--dry-run`, `--json`, …). */
  boolean(name: string): boolean;
  /** True for an explicit negated form (`--no-verify-checksums`). */
  negated(name: string): boolean;
  /** Truncated integer value, or `UsageError` when it is not a number. */
  integer(name: string): number | undefined;
}

/** Shape `commands.ts` prints/dispatches; compatible with its `CommandOutcome`. */
export interface Wave31CommandOutcome {
  data: Record<string, unknown>;
  text: string;
  exitCode?: number;
  /** Serve-style handlers keep running; unused by the Wave 31 commands. */
  silent?: boolean;
}

function normalizeFlagName(name: string): string {
  return name
    .replace(/^--/u, "")
    .replace(/([a-z0-9])([A-Z])/gu, "$1-$2")
    .toLowerCase();
}

const FALSY_FLAG_VALUES = new Set(["false", "0", "no", "off"]);

/** Adapt `parseArgv`'s `flags` map + `booleans` set to a `Wave31FlagReader`. */
export function createWave31FlagReader(
  flags: Wave31FlagSource = new Map<string, string[]>(),
  booleans: Iterable<string> = [],
): Wave31FlagReader {
  const booleanFlags = new Set<string>();
  for (const entry of booleans) booleanFlags.add(normalizeFlagName(entry));

  const present = (name: string): boolean => {
    const key = normalizeFlagName(name);
    if (booleanFlags.has(key)) return true;
    if (flags instanceof Map) return flags.has(key);
    return flags[key] !== undefined;
  };

  const readAll = (name: string): string[] => {
    const key = normalizeFlagName(name);
    if (flags instanceof Map) {
      const values = flags.get(key);
      return values ? [...values] : [];
    }
    const raw = flags[key];
    if (raw === undefined) return [];
    return typeof raw === "string" ? [raw] : [...raw];
  };

  const reader: Wave31FlagReader = {
    value(name: string): string | undefined {
      const values = readAll(name);
      return values[values.length - 1];
    },
    values(name: string): string[] {
      return readAll(name);
    },
    boolean(name: string): boolean {
      if (!present(name)) return false;
      const values = readAll(name);
      // A bare `--flag`, or a parser that stores presence with no value, is true.
      if (values.length === 0) return true;
      const last = values[values.length - 1] as string;
      return !FALSY_FLAG_VALUES.has(last.trim().toLowerCase());
    },
    negated(name: string): boolean {
      return reader.boolean(`no-${normalizeFlagName(name)}`);
    },
    integer(name: string): number | undefined {
      const raw = reader.value(name);
      if (raw === undefined) return undefined;
      const value = Number(raw);
      if (!Number.isFinite(value)) {
        throw new UsageError(`--${normalizeFlagName(name)} must be a number`);
      }
      return Math.trunc(value);
    },
  };
  return reader;
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function warningLines(warnings: readonly string[], errors: readonly string[] = []): string[] {
  const lines: string[] = [];
  if (warnings.length > 0) lines.push(`warnings: ${warnings.join("; ")}`);
  if (errors.length > 0) lines.push(`errors: ${errors.join("; ")}`);
  return lines;
}

function countLine(
  skipped: number,
  duplicates: number,
): string[] {
  const lines: string[] = [];
  if (skipped > 0) lines.push(`${skipped} skipped`);
  if (duplicates > 0) lines.push(`${duplicates} already present`);
  return lines;
}

function cogxSummary(report: CogxImportReport, dirPath: string): string {
  const prefix = report.dryRun ? "Dry run: " : "Imported ";
  const head =
    `${prefix}COGX ${report.version} archive from ${dirPath} into ${report.scopeId}: ` +
    `${report.evidenceImported} evidence, ${report.beliefsImported} beliefs ` +
    `(${report.documents} documents, ${report.episodes} episodes, ` +
    `${report.facts} facts, ${report.memories} memories)`;
  const lines = [head];
  const extras = countLine(report.skipped, report.duplicates);
  if (report.entities > 0) extras.push(`${report.entitiesAttached} entities attached`);
  if (report.credentialsSkipped) extras.push("permissions.json skipped");
  if (extras.length > 0) lines.push(extras.join(", "));
  lines.push(...warningLines(report.warnings, report.errors));
  return lines.join("\n");
}

function mem0Summary(report: Mem0ImportReport, filePath: string): string {
  const prefix = report.dryRun ? "Dry run: " : "Imported ";
  const head =
    `${prefix}Mem0 export from ${filePath} into ${report.scopeId}: ` +
    `${report.messagesImported} messages, ${report.memoriesImported} memories, ` +
    `${report.beliefsImported} beliefs`;
  const lines = [head];
  const extras = countLine(report.skipped, report.duplicates);
  if (report.beliefsSuperseded > 0) extras.push(`${report.beliefsSuperseded} beliefs superseded`);
  if (report.tombstonesCreated > 0) extras.push(`${report.tombstonesCreated} tombstones`);
  if (report.retractedEvidenceIds.length > 0) {
    extras.push(`${report.retractedEvidenceIds.length} evidence retracted`);
  }
  if (report.historyEvents > 0) {
    extras.push(
      `${report.historyEvents} history events ` +
        `(${report.historyAdds} add, ${report.historyUpdates} update, ${report.historyDeletes} delete)`,
    );
  }
  if (extras.length > 0) lines.push(extras.join(", "));
  lines.push(...warningLines(report.warnings));
  return lines.join("\n");
}

function skillSummary(
  artifact: CompiledSkillArtifact,
  scopeId: string,
  outPath: string | undefined,
  check: CompiledSkillFreshness | undefined,
): string {
  const destination = outPath ?? "stdout";
  const lines = [
    `Compiled ${artifact.counts.rules} rules and ${artifact.counts.contested} contested claims ` +
      `from ${scopeId} (${artifact.counts.evidence} cited evidence) to ${destination}`,
  ];
  if (artifact.warnings.length > 0) {
    lines.push(...warningLines(artifact.warnings));
  }
  if (check) lines.push(freshnessLine(check));
  return lines.join("\n");
}

function freshnessLine(check: CompiledSkillFreshness): string {
  if (check.fresh) {
    return (
      `Fresh: ${check.checkedEvidence} cited evidence and ${check.checkedBeliefs} ` +
      "cited beliefs still match the graph."
    );
  }
  const parts = [
    `${check.staleEvidenceIds.length} stale evidence`,
    `${check.staleBeliefIds.length} stale beliefs`,
    `${check.contestedBeliefIds.length} newly contested`,
  ];
  return `STALE (${parts.join(", ")}): ${check.reasons.join("; ")}`;
}

function isProvenanceEvidenceItem(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  if (typeof item["evidenceId"] !== "string" || item["evidenceId"].length === 0) return false;
  if (typeof item["contentHash"] !== "string") return false;
  if (item["sourceUri"] !== undefined && typeof item["sourceUri"] !== "string") return false;
  if (item["quote"] !== undefined && typeof item["quote"] !== "string") return false;
  return true;
}

const PROVENANCE_BELIEF_ROLES = new Set(["rule", "parent", "contested"]);

function isProvenanceBeliefItem(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  if (typeof item["beliefId"] !== "string" || item["beliefId"].length === 0) return false;
  if (typeof item["claimKey"] !== "string" || item["claimKey"].length === 0) return false;
  if (typeof item["standing"] !== "string" || item["standing"].length === 0) return false;
  if (typeof item["integrity"] !== "string" || item["integrity"].length === 0) return false;
  if (typeof item["contentHash"] !== "string") return false;
  if (typeof item["role"] !== "string" || !PROVENANCE_BELIEF_ROLES.has(item["role"])) return false;
  return true;
}

/**
 * Structural validation of a `--check` artifact.
 *
 * Returns the reason the value is not a compiled-skill artifact (or
 * `undefined` when it is), so the caller can raise one precise `UsageError`
 * instead of a generic shape failure. Provenance *items* are validated too:
 * an artifact whose evidence/belief citations are malformed can never prove
 * freshness.
 */
function artifactProblem(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return "is not a JSON object";
  }
  const candidate = value as Record<string, unknown>;
  const provenance = candidate["provenance"];
  if (typeof provenance !== "object" || provenance === null || Array.isArray(provenance)) {
    return "is missing provenance";
  }
  const prov = provenance as Record<string, unknown>;
  if (typeof prov["scopeId"] !== "string" || prov["scopeId"].length === 0) {
    return "is missing provenance.scopeId";
  }
  if (!Array.isArray(prov["evidence"])) return "is missing provenance.evidence";
  if (!Array.isArray(prov["beliefs"])) return "is missing provenance.beliefs";
  const evidence = prov["evidence"] as unknown[];
  for (let index = 0; index < evidence.length; index += 1) {
    if (!isProvenanceEvidenceItem(evidence[index])) {
      return `has a malformed provenance.evidence item at index ${index}`;
    }
  }
  const beliefs = prov["beliefs"] as unknown[];
  for (let index = 0; index < beliefs.length; index += 1) {
    if (!isProvenanceBeliefItem(beliefs[index])) {
      return `has a malformed provenance.beliefs item at index ${index}`;
    }
  }
  if (!Array.isArray(candidate["rules"])) return "is missing rules";
  if (!Array.isArray(prov["beliefIds"]) || !Array.isArray(prov["evidenceIds"])) {
    return "is missing provenance id lists";
  }
  return undefined;
}

/** Accept both the raw artifact and the `--json` envelope `{ artifact }`. */
function checkArtifactFrom(parsed: unknown): CompiledSkillArtifact {
  const candidate =
    typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) &&
    Object.prototype.hasOwnProperty.call(parsed, "artifact")
      ? (parsed as { artifact: unknown }).artifact
      : parsed;
  const problem = artifactProblem(candidate);
  if (problem !== undefined) throw new UsageError(problem);
  return candidate as CompiledSkillArtifact;
}

// ---------------------------------------------------------------------------
// cortex import-cogx <dir>
// ---------------------------------------------------------------------------

/**
 * `cortex import-cogx <dir> [--scope <id>] [--dry-run] [--no-verify-checksums]
 * [--require-checksums] [--on-tamper abort|skip] [--json]`
 *
 * The manifest, the version and every record checksum are validated before the
 * first write; `--dry-run` stops right after the planned counts, so a rehearsal
 * never mutates SQLite.
 */
export async function commandImportCogx(
  ctx: Wave31CliContext,
  positionals: string[],
  flags: Wave31FlagReader,
): Promise<Wave31CommandOutcome> {
  const rawDir = positionals.join(" ").trim() || flags.value("dir");
  if (!rawDir) throw new UsageError("import-cogx requires <dir>");
  const dirPath = resolve(rawDir);
  if (!isDirectory(dirPath)) {
    throw new UsageError(`import-cogx: ${dirPath} is not a readable directory`);
  }

  const rawTamper = flags.value("on-tamper");
  let onTamper: "refuse" | "skip" | undefined;
  if (rawTamper !== undefined) {
    const normalized = rawTamper.trim().toLowerCase();
    if (normalized === "abort" || normalized === "refuse" || normalized === "fail") {
      onTamper = "refuse";
    } else if (normalized === "skip") {
      onTamper = "skip";
    } else {
      throw new UsageError("--on-tamper must be abort or skip");
    }
  }

  const verifyChecksums = flags.negated("verify-checksums")
    ? false
    : flags.boolean("verify-checksums")
      ? true
      : undefined;
  const scopeId = flags.value("scope") ?? ctx.scopeId;

  const report = await importCogxDirectory(ctx.engine, ctx.signer, dirPath, {
    scopeId,
    dryRun: flags.boolean("dry-run"),
    ...(verifyChecksums !== undefined ? { verifyChecksums } : {}),
    requireChecksums: flags.boolean("require-checksums"),
    ...(onTamper !== undefined ? { onTamper } : {}),
  });

  return {
    data: { command: "import-cogx", success: true, path: dirPath, ...report },
    text: cogxSummary(report, dirPath),
    ...(report.errors.length > 0 ? { exitCode: 1 } : {}),
  };
}

// ---------------------------------------------------------------------------
// cortex import-mem0 <file>
// ---------------------------------------------------------------------------

function coerceMem0Bundle(parsed: unknown, filePath: string): Mem0ExportBundle {
  if (Array.isArray(parsed)) {
    // A bare Mem0 memories array is the same archive without the wrapper.
    return { memories: parsed as Mem0ExportBundle["memories"] };
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new UsageError(
      `import-mem0: ${filePath} must be a Mem0 export object or an array of memories`,
    );
  }
  const record = parsed as Record<string, unknown>;
  for (const key of ["messages", "memories", "history"] as const) {
    const value = record[key];
    if (value === undefined || value === null) continue;
    if (!Array.isArray(value)) {
      throw new UsageError(`import-mem0: ${filePath} has a non-array '${key}' field`);
    }
  }
  if (
    !Array.isArray(record["messages"]) &&
    !Array.isArray(record["memories"]) &&
    !Array.isArray(record["history"])
  ) {
    throw new UsageError(
      `import-mem0: ${filePath} carries no messages, memories or history`,
    );
  }
  return record as Mem0ExportBundle;
}

/**
 * `cortex import-mem0 <file> [--scope <id>] [--dry-run] [--json]`
 *
 * Messages stay verbatim evidence, memories become evidence + fact beliefs and
 * every `DELETE` history event becomes a real value-keyed tombstone.
 */
export async function commandImportMem0(
  ctx: Wave31CliContext,
  positionals: string[],
  flags: Wave31FlagReader,
): Promise<Wave31CommandOutcome> {
  const rawFile = positionals.join(" ").trim() || flags.value("file");
  if (!rawFile) throw new UsageError("import-mem0 requires <file>");
  const filePath = resolve(rawFile);

  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch {
    throw new UsageError(`import-mem0: cannot read ${filePath}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new UsageError(`import-mem0: ${filePath} is not valid JSON`);
  }
  const bundle = coerceMem0Bundle(parsed, filePath);
  const scopeId = flags.value("scope") ?? ctx.scopeId;

  const report = await importMem0Export(ctx.engine, ctx.signer, bundle, {
    scopeId,
    dryRun: flags.boolean("dry-run"),
  });

  return {
    data: { command: "import-mem0", success: true, path: filePath, ...report },
    text: mem0Summary(report, filePath),
  };
}

// ---------------------------------------------------------------------------
// cortex compile-skill
// ---------------------------------------------------------------------------

/**
 * `cortex compile-skill --name <name> [--description <desc>] [--scope <id>]
 * [--skill-version <semver>] [--category <cat>] [--max-beliefs <n>]
 * [--include-contested] [--claim-key <k>...] [--out <path>] [--check <path>]
 * [--json]`
 *
 * `--skill-version` is the skill's own semver (`--version=<semver>` is also
 * accepted, but a bare `--version` stays the global version flag). Without
 * `--out` the rendered `SKILL.md` is the human output; with `--out` it is
 * written (parent directories created) and the text becomes a summary.
 * `--check <path>` re-verifies a previously written artifact (raw JSON or the
 * `--json` envelope) against the live graph and exits non-zero when stale.
 */
export async function commandCompileSkill(
  ctx: Wave31CliContext,
  _positionals: string[],
  flags: Wave31FlagReader,
): Promise<Wave31CommandOutcome> {
  const name = flags.value("name");
  if (!name || name.trim().length === 0) {
    throw new UsageError("compile-skill requires --name <name>");
  }
  const scopeId = flags.value("scope") ?? ctx.scopeId;
  const description =
    flags.value("description") ??
    `Compiled from Cortex scope ${scopeId} signed evidence and standing beliefs.`;
  // `--skill-version` never collides with the global boolean `--version`;
  // `--version=<semver>` (the `=` form) is still honoured.
  const version = flags.value("skill-version") ?? flags.value("version");
  if (version !== undefined && version.trim().length === 0) {
    throw new UsageError("--skill-version requires a semver value");
  }

  const rawCategory = flags.value("category");
  let category: SkillCategory | undefined;
  if (rawCategory !== undefined) {
    const value = rawCategory.trim().toLowerCase();
    if (!(SKILL_CATEGORIES as readonly string[]).includes(value)) {
      throw new UsageError(
        `--category must be one of ${SKILL_CATEGORIES.join(", ")}`,
      );
    }
    category = value as SkillCategory;
  }

  const rawMaxBeliefs = flags.value("max-beliefs");
  let maxBeliefs: number | undefined;
  if (rawMaxBeliefs !== undefined) {
    const trimmed = rawMaxBeliefs.trim();
    const parsed = Number(trimmed);
    if (trimmed.length === 0 || !Number.isFinite(parsed) || !Number.isInteger(parsed)) {
      throw new UsageError("--max-beliefs must be an integer");
    }
    if (parsed < 1) throw new UsageError("--max-beliefs must be a positive integer");
    maxBeliefs = parsed;
  }
  const claimKeys = flags
    .values("claim-key")
    .map((value) => value.trim())
    .filter((value) => value.length > 0);

  const rawOut = flags.value("out");
  const rawCheck = flags.value("check");
  if (rawOut !== undefined && rawCheck !== undefined) {
    throw new UsageError("compile-skill accepts either --out or --check, not both");
  }

  const artifact = compileSkillFromGraph(ctx.engine, scopeId, {
    name: name.trim(),
    description,
    ...(version !== undefined ? { version: version.trim() } : {}),
    ...(category !== undefined ? { category } : {}),
    ...(maxBeliefs !== undefined ? { maxBeliefs } : {}),
    ...(claimKeys.length > 0 ? { claimKeys } : {}),
    includeContested: flags.boolean("include-contested"),
  });

  let outPath: string | undefined;
  if (rawOut !== undefined) {
    if (rawOut.trim().length === 0) throw new UsageError("--out requires a path");
    outPath = resolve(rawOut);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, artifact.markdown, "utf8");
  }

  let check: CompiledSkillFreshness | undefined;
  if (rawCheck !== undefined) {
    if (rawCheck.trim().length === 0) throw new UsageError("--check requires a path");
    const checkPath = resolve(rawCheck);
    let previous: unknown;
    try {
      previous = JSON.parse(readFileSync(checkPath, "utf8")) as unknown;
    } catch {
      throw new UsageError(
        `compile-skill --check requires a JSON compiled-skill artifact at ${checkPath}`,
      );
    }
    let recorded: CompiledSkillArtifact;
    try {
      recorded = checkArtifactFrom(previous);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new UsageError(`compile-skill --check: ${checkPath} ${reason}`);
    }
    const recordedScope = recorded.provenance.scopeId;
    check = checkCompiledSkillFreshness(
      ctx.engine,
      typeof recordedScope === "string" && recordedScope.length > 0
        ? recordedScope
        : scopeId,
      recorded,
    );
  }

  const data: Record<string, unknown> = {
    command: "compile-skill",
    success: true,
    ...(outPath !== undefined ? { outPath } : {}),
    artifact,
    ...(check !== undefined ? { check } : {}),
  };
  // No `--out`/`--check` means the rendered SKILL.md *is* the human output.
  const text =
    outPath !== undefined || check !== undefined
      ? skillSummary(artifact, scopeId, outPath, check)
      : artifact.markdown;

  return {
    data,
    text,
    ...(check !== undefined && !check.fresh ? { exitCode: 1 } : {}),
  };
}
