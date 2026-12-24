/**
 * Wave 54 §6.2 — standalone CLI preview handler for neutral local archives.
 *
 * Registered by the shared CLI (`commands.ts`), which injects the real core
 * `previewLocalArchive` reader through `ArchivePreviewCliContext`. All parsing,
 * checksum, size, path and omission checks stay in `previewLocalArchive`; this
 * handler opens no database and never touches the archive directory.
 *
 * Apply is pending: `--apply` always refuses with `exitCode: 1` and zero
 * writes until staging, replay, provenance and rollback are verified and a
 * real apply path exists. No boolean proof bypass or test executor is shipped.
 */

import { resolve } from "node:path";

import { UsageError } from "./errors.ts";

// ---------------------------------------------------------------------------
// Structural archive-preview contract (satisfied by core p54-archive.ts)
// ---------------------------------------------------------------------------

export interface ArchivePreviewLimits {
  maxManifestBytes: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  maxScopes: number;
  maxSources: number;
  maxClaims: number;
  maxIdentities: number;
}

export interface ArchivePreviewScopeMapping {
  archiveScopeId: string;
  proposedScopeId: string;
  name?: string;
  kind: string;
  isolated: boolean;
  declaredKind?: string;
  ambiguousIdentity?: boolean;
}

export interface ArchivePreviewSkippedField {
  location: string;
  field: string;
  reason: string;
}

export interface ArchivePreviewOmission {
  kind: string;
  location: string;
  field: string;
  count?: number;
  reason: string;
}

export interface ArchivePreviewWarning {
  code: string;
  location: string;
  field?: string;
  message: string;
}

export interface ArchivePreviewError {
  code: string;
  location: string;
  field?: string;
  message: string;
}

/** Minimal structural view of `LocalArchivePreview` used by the handler. */
export interface ArchivePreviewReport {
  dryRun: boolean;
  schema: string | null;
  archiveId: string | null;
  ok: boolean;
  limits: ArchivePreviewLimits;
  scopeMappings: ArchivePreviewScopeMapping[];
  sources: unknown[];
  claims: unknown[];
  identities: unknown[];
  supportedFields: string[];
  skippedFields: ArchivePreviewSkippedField[];
  omissions: ArchivePreviewOmission[];
  warnings: ArchivePreviewWarning[];
  errors: ArchivePreviewError[];
  counts: {
    scopes: number;
    sources: number;
    acceptedSources: number;
    claims: number;
    acceptedClaims: number;
    totalBytes: number;
  };
}

export interface ArchivePreviewOptions {
  limits?: Partial<ArchivePreviewLimits>;
}

/** Injected reader contract; core's `previewLocalArchive` satisfies it. */
export type LocalArchivePreviewer = (
  archiveDir: string,
  options?: ArchivePreviewOptions,
) => ArchivePreviewReport;

// ---------------------------------------------------------------------------
// Context, flags and outcome — structural seam compatible with commands.ts
// ---------------------------------------------------------------------------

/** Everything the standalone handler needs; no engine or database is used. */
export interface ArchivePreviewCliContext {
  env?: Record<string, string | undefined>;
  /**
   * Real preview reader bound by `bind54` (usually core `previewLocalArchive`).
   * Injected so this standalone module does not depend on core's shared barrel.
   */
  previewLocalArchive?: LocalArchivePreviewer;
}

/** Plain values a flag may resolve to, matching `ParsedInvocation.flags`. */
export type ArchivePreviewFlagSource =
  | Map<string, string[]>
  | Readonly<Record<string, string | readonly string[] | undefined>>;

/** Minimal flag surface shared with the Wave 31/32 CLI handlers. */
export interface ArchivePreviewFlagReader {
  value(name: string): string | undefined;
  values(name: string): string[];
  boolean(name: string): boolean;
  negated(name: string): boolean;
  integer(name: string): number | undefined;
}

/** Shape `commands.ts` prints/dispatches; compatible with `CommandOutcome`. */
export interface ArchivePreviewCommandOutcome {
  data: Record<string, unknown>;
  text: string;
  exitCode?: number;
}

function normalizeFlagName(name: string): string {
  return name
    .replace(/^--/u, "")
    .replace(/([a-z0-9])([A-Z])/gu, "$1-$2")
    .toLowerCase();
}

const FALSY_FLAG_VALUES = new Set(["false", "0", "no", "off"]);

/** Build a real flag reader for standalone use or isolated direct tests. */
export function createArchivePreviewFlagReader(
  flags: ArchivePreviewFlagSource = new Map<string, string[]>(),
  booleans: Iterable<string> = [],
): ArchivePreviewFlagReader {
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

  const reader: ArchivePreviewFlagReader = {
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
      const parsed = Number(raw);
      if (!Number.isFinite(parsed)) {
        throw new UsageError(`--${normalizeFlagName(name)} must be a number`);
      }
      return Math.trunc(parsed);
    },
  };
  return reader;
}

// ---------------------------------------------------------------------------
// Pending apply disposition
// ---------------------------------------------------------------------------

export const ARCHIVE_APPLY_PROOFS = [
  "staging",
  "replay",
  "provenance",
  "rollback",
] as const;

export type ArchiveApplyProof = (typeof ARCHIVE_APPLY_PROOFS)[number];

export interface ArchiveApplyDisposition {
  requested: boolean;
  allowed: boolean;
  applied: boolean;
  status: "pending";
  requiredProofs: ArchiveApplyProof[];
  verifiedProofs: Record<ArchiveApplyProof, boolean>;
  missingProofs: ArchiveApplyProof[];
  reason: string;
}

const PENDING_PROOF_FLAGS: Record<ArchiveApplyProof, boolean> = {
  staging: false,
  replay: false,
  provenance: false,
  rollback: false,
};

/** Apply is always pending; --apply never mutates and always reports pending. */
export function archiveApplyDisposition(requested: boolean): ArchiveApplyDisposition {
  const proofFlags = { ...PENDING_PROOF_FLAGS };
  const missingProofs = ARCHIVE_APPLY_PROOFS.filter((proof) => !proofFlags[proof]);
  return {
    requested,
    allowed: false,
    applied: false,
    status: "pending",
    requiredProofs: [...ARCHIVE_APPLY_PROOFS],
    verifiedProofs: proofFlags,
    missingProofs,
    reason: requested
      ? `apply pending: missing verified ${missingProofs.join(", ")}`
      : `preview only; explicit apply requires verified ${missingProofs.join(", ")}`,
  };
}

const LIMIT_FLAGS: ReadonlyArray<readonly [keyof ArchivePreviewLimits, string]> = [
  ["maxManifestBytes", "max-manifest-bytes"],
  ["maxFileBytes", "max-file-bytes"],
  ["maxTotalBytes", "max-total-bytes"],
  ["maxScopes", "max-scopes"],
  ["maxSources", "max-sources"],
  ["maxClaims", "max-claims"],
  ["maxIdentities", "max-identities"],
];

function readLimits(
  flags: ArchivePreviewFlagReader,
): Partial<ArchivePreviewLimits> | undefined {
  const overrides: Partial<ArchivePreviewLimits> = {};
  let any = false;
  for (const [key, flag] of LIMIT_FLAGS) {
    const value = flags.integer(flag);
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new UsageError(`--${flag} must be a positive integer`);
    }
    overrides[key] = value;
    any = true;
  }
  return any ? overrides : undefined;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function fieldLocation(location: string, field: string): string {
  return location.length > 0 ? `${location}.${field}` : field;
}

function archivePreviewText(
  preview: ArchivePreviewReport,
  dirPath: string,
  apply: ArchiveApplyDisposition,
): string {
  const lines: string[] = [
    `Archive preview: ${dirPath}`,
    `Schema: ${preview.schema ?? "unknown"}; archive: ${preview.archiveId ?? "unknown"}; status: ${preview.ok ? "ok" : "errors"}`,
    "Dry run: yes (no writes)",
    `Counts: ${preview.counts.scopes} scopes, ${preview.counts.acceptedSources}/${preview.counts.sources} sources accepted, ` +
      `${preview.counts.acceptedClaims}/${preview.counts.claims} claims accepted, ${preview.counts.totalBytes} bytes`,
  ];

  if (preview.scopeMappings.length === 0) {
    lines.push("Scope mappings: none");
  } else {
    lines.push("Scope mappings:");
    for (const mapping of preview.scopeMappings) {
      const details = [
        "private",
        "isolated",
        ...(mapping.declaredKind !== undefined ? [`declared ${mapping.declaredKind}`] : []),
        ...(mapping.ambiguousIdentity ? ["ambiguous identity"] : []),
      ];
      lines.push(
        `  ${mapping.archiveScopeId} -> ${mapping.proposedScopeId} (${details.join(", ")})`,
      );
    }
  }

  lines.push(
    `Supported fields (${preview.supportedFields.length}): ${preview.supportedFields.join(", ") || "none"}`,
  );

  if (preview.skippedFields.length === 0) {
    lines.push("Skipped fields: none");
  } else {
    lines.push("Skipped fields:");
    for (const skipped of preview.skippedFields) {
      lines.push(
        `  ${fieldLocation(skipped.location, skipped.field)} (${skipped.reason})`,
      );
    }
  }

  if (preview.omissions.length === 0) {
    lines.push("Omissions: none");
  } else {
    lines.push("Omissions:");
    for (const omission of preview.omissions) {
      const count = omission.count !== undefined ? ` x${omission.count}` : "";
      lines.push(
        `  ${omission.kind} ${fieldLocation(omission.location, omission.field)}${count}: ${omission.reason}`,
      );
    }
  }

  if (preview.warnings.length > 0) {
    lines.push(`Warnings (${preview.warnings.length}):`);
    for (const warning of preview.warnings) {
      const field =
        warning.field !== undefined
          ? ` ${fieldLocation(warning.location, warning.field)}`
          : ` ${warning.location}`;
      lines.push(`  ${warning.code}${field}: ${warning.message}`);
    }
  } else {
    lines.push("Warnings: none");
  }

  if (preview.errors.length > 0) {
    lines.push(`Errors (${preview.errors.length}):`);
    for (const error of preview.errors) {
      const field =
        error.field !== undefined
          ? ` ${fieldLocation(error.location, error.field)}`
          : ` ${error.location}`;
      lines.push(`  ${error.code}${field}: ${error.message}`);
    }
  } else {
    lines.push("Errors: none");
  }

  lines.push(
    apply.requested
      ? `Apply: pending (missing verified ${apply.missingProofs.join(", ")})`
      : `Apply: pending (preview only; missing verified ${apply.missingProofs.join(", ")})`,
  );
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// cortex archive-preview <dir>
// ---------------------------------------------------------------------------

/**
 * Preview a neutral local archive without writing anything.
 *
 * Flags:
 *  - `<dir>` or `--archive <dir>` / `--dir <dir>` (required)
 *  - `--apply` (always pending/refused; preview remains zero-write)
 *  - `--max-manifest-bytes`, `--max-file-bytes`, `--max-total-bytes`,
 *    `--max-scopes`, `--max-sources`, `--max-claims`, `--max-identities`
 *
 * A malformed or unsafe archive returns `success:false` with `exitCode: 1`;
 * missing arguments, missing reader injection or invalid limit flags throw
 * `UsageError`.
 */
export async function commandArchivePreview(
  ctx: ArchivePreviewCliContext,
  positionals: string[],
  flags: ArchivePreviewFlagReader,
): Promise<ArchivePreviewCommandOutcome> {
  const rawDir =
    positionals.join(" ").trim() ||
    flags.value("archive") ||
    flags.value("dir");
  if (!rawDir) {
    throw new UsageError("archive-preview requires <dir>");
  }
  const previewer = ctx?.previewLocalArchive;
  if (typeof previewer !== "function") {
    throw new UsageError("archive-preview requires an injected previewLocalArchive reader");
  }

  const dirPath = resolve(rawDir);
  const limits = readLimits(flags);
  const preview = previewer(dirPath, limits ? { limits } : {});

  const requested = flags.boolean("apply");
  const apply = archiveApplyDisposition(requested);
  const success = preview.ok && !requested;
  const data: Record<string, unknown> = {
    command: "archive-preview",
    success,
    mode: "preview",
    previewOnly: true,
    path: dirPath,
    ...preview,
    apply,
  };

  const text = archivePreviewText(preview, dirPath, apply);
  const exitCode = success ? undefined : 1;

  return {
    data,
    text,
    ...(exitCode !== undefined ? { exitCode } : {}),
  };
}
