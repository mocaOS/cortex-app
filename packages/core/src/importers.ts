/**
 * Wave 30 Slice E — lossless external-memory importers.
 *
 * Two archives matter here, and both are imported through the *only* legal
 * write paths (`recordEvidence`, `assertBelief`, `forget`), never through SQL:
 *
 *  - **COGX 0.1 / 0.2** (Cognee archive format): `manifest.json` plus optional
 *    `documents.jsonl` / `episodes.jsonl` / `entities.jsonl` / `facts.jsonl` /
 *    `memories.jsonl`. The importer refuses any major version it does not know,
 *    verifies per-record SHA-256 checksums (fail-closed by default), never
 *    silently mixes an archive's embedding model with the local one, and
 *    *always* skips `permissions.json` — a COGX archive carries password
 *    hashes there and credentials must never become evidence.
 *
 *  - **Mem0 export / `history.db`**: pre-extraction `messages`, extracted
 *    `memories` and the `history` log. Messages are preserved verbatim as
 *    immutable evidence, memories become evidence + fact beliefs, and every
 *    `DELETE` history event becomes a real value-keyed Cortex tombstone, so a
 *    deleted Mem0 memory can never resurrect on re-ingest.
 *
 * Both importers support `dryRun: true`, which validates the manifest, the
 * version, every checksum and the planned counts without mutating SQLite.
 */

import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, sep } from "node:path";

import { canonicalize, normalizeValueText, sha256Hex } from "./crypto.ts";
import type { CortexEngine } from "./engine.ts";
import {
  CortexError,
  isEvidenceStatusAlive,
  type BeliefRecord,
  type EvidenceRecord,
  type PrincipalKeypair,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** COGX stream name → file name inside the archive directory. */
export const COGX_STREAM_FILES = {
  documents: "documents.jsonl",
  episodes: "episodes.jsonl",
  entities: "entities.jsonl",
  facts: "facts.jsonl",
  memories: "memories.jsonl",
} as const;

export type CogxStreamName = keyof typeof COGX_STREAM_FILES;

/** Hash function used for COGX per-record checksums. */
export function cogxRecordChecksum(record: Record<string, unknown>): string {
  const payload: Record<string, unknown> = {};
  for (const key of Object.keys(record)) {
    if (key === "checksum") continue;
    payload[key] = record[key];
  }
  return sha256Hex(canonicalize(payload));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pickString(
  row: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return undefined;
}

function pickRecord(
  row: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> | undefined {
  for (const key of keys) {
    const value = row[key];
    if (isRecord(value)) return value;
  }
  return undefined;
}

function pickStringArray(row: Record<string, unknown>, keys: readonly string[]): string[] {
  const out: string[] = [];
  for (const key of keys) {
    const value = row[key];
    if (Array.isArray(value)) {
      for (const entry of value) {
        if (typeof entry === "string" && entry.trim().length > 0) out.push(entry);
      }
    } else if (typeof value === "string" && value.trim().length > 0) {
      out.push(value);
    }
  }
  return out;
}

/** Epoch milliseconds from a number (already ms) or an ISO-8601 / numeric string. */
function toEpochMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric;
  }
  return undefined;
}

function readJsonObject(path: string, code: string): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new CortexError(code, `cannot read ${path}`);
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (isRecord(parsed)) return parsed;
  } catch {
    // fall through to the typed error below
  }
  throw new CortexError(code, `${path} is not a JSON object`);
}

function parseJsonl(path: string, label: string): Array<Record<string, unknown>> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new CortexError("import.malformed_record", `${label}: cannot read file`);
  }
  const trimmed = text.trim();
  if (trimmed.length === 0) return [];
  if (trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      throw new CortexError("import.malformed_record", `${label} is not valid JSON`);
    }
    if (!Array.isArray(parsed)) {
      throw new CortexError("import.malformed_record", `${label} is not a JSON array`);
    }
    return parsed.map((entry, index) => {
      if (!isRecord(entry)) {
        throw new CortexError(
          "import.malformed_record",
          `${label}[${index}] is not a JSON object`,
        );
      }
      return entry;
    });
  }
  const rows: Array<Record<string, unknown>> = [];
  let lineNumber = 0;
  for (const line of trimmed.split(/\r?\n/u)) {
    lineNumber += 1;
    const value = line.trim();
    if (value.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(value) as unknown;
    } catch {
      throw new CortexError(
        "import.malformed_record",
        `${label}:${lineNumber} is not valid JSON`,
      );
    }
    if (!isRecord(parsed)) {
      throw new CortexError(
        "import.malformed_record",
        `${label}:${lineNumber} is not a JSON object`,
      );
    }
    rows.push(parsed);
  }
  return rows;
}

/**
 * Reject any archive file whose *resolved* path escapes the archive root.
 *
 * `join(dirPath, name)` alone cannot catch a symlinked `documents.jsonl`
 * pointing at `/etc/passwd` or `../../secrets`; resolving both the root and the
 * file through `realpathSync` (after an `lstatSync` symlink check) can.
 */
function assertArchiveFile(rootReal: string, path: string): void {
  let linkInfo: ReturnType<typeof lstatSync>;
  try {
    linkInfo = lstatSync(path);
  } catch {
    throw new CortexError("import.unsafe_path", `${path} cannot be inspected`);
  }
  const target = linkInfo.isSymbolicLink() ? realpathSync(path) : path;
  let real: string;
  try {
    real = realpathSync(target);
  } catch {
    throw new CortexError("import.unsafe_path", `${path} cannot be resolved`);
  }
  if (real !== rootReal && !real.startsWith(`${rootReal}${sep}`)) {
    throw new CortexError(
      "import.unsafe_path",
      `${path} resolves outside the archive root (${real})`,
      { path, root: rootReal, real },
    );
  }
  if (!statSync(path).isFile()) {
    throw new CortexError("import.unsafe_path", `${path} is not a regular file`, { path });
  }
}

function isTombstoneBlocked(error: unknown): boolean {
  return error instanceof CortexError && error.code === "tombstone_blocked";
}

/**
 * Deterministic evidence id for an imported record.
 *
 * `recordEvidence()` already deduplicates on its own derived id, but an import
 * needs the id *before* the write twice: to count duplicates in a dry run and
 * to make a re-import a no-op. Deriving it from (scope, source, content) keeps
 * the id stable across runs without depending on wall-clock time.
 */
export function importEvidenceId(scopeId: string, sourceUri: string, content: string): string {
  return `ev_${sha256Hex(
    canonicalize({ scopeId, sourceUri, contentHash: sha256Hex(content) }),
  ).slice(0, 24)}`;
}

/** Deterministic belief id for an imported claim. */
export function importBeliefId(
  scopeId: string,
  claimKey: string,
  content: string,
  derivedFrom: readonly string[],
): string {
  return `bl_${sha256Hex(
    canonicalize({
      scopeId,
      claimKey,
      content,
      derivedFrom: [...derivedFrom].sort(),
    }),
  ).slice(0, 24)}`;
}

interface ResolvedScope {
  scopeId: string;
  created: boolean;
  warning?: string;
}

/**
 * Resolve the destination scope.
 *
 * An explicit `scopeId` must already exist. Without one, the importer targets
 * a deterministic scope derived from the archive label, creating it only on a
 * real (non-dry) import. `dryRun` therefore never mutates the scope table.
 */
function resolveImportScope(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  requestedScopeId: string | undefined,
  label: string,
  dryRun: boolean,
): ResolvedScope {
  if (requestedScopeId) {
    if (!engine.getScope(requestedScopeId)) {
      throw new CortexError(
        "import.scope_not_found",
        `scope ${requestedScopeId} does not exist`,
        { scopeId: requestedScopeId },
      );
    }
    return { scopeId: requestedScopeId, created: false };
  }
  const name = label.trim().length > 0 ? label.trim() : "import";
  const predictedId = `scope_${sha256Hex(canonicalize({ name, kind: "private" })).slice(0, 16)}`;
  if (engine.getScope(predictedId)) return { scopeId: predictedId, created: false };
  if (dryRun) {
    return {
      scopeId: predictedId,
      created: false,
      warning: `dry run: scope '${name}' does not exist yet and would be created on import`,
    };
  }
  const scope = engine.createScope({ name, kind: "private" }, signer);
  return { scopeId: scope.id, created: true };
}

// ---------------------------------------------------------------------------
// COGX archive importer
// ---------------------------------------------------------------------------

export interface CogxImportOptions {
  scopeId?: string;
  /** Validate manifest, version, checksums and counts without mutating SQLite. */
  dryRun?: boolean;
  /** Verify per-record SHA-256 checksums (default `true`). */
  verifyChecksums?: boolean;
  /**
   * Fail closed when a record omits its `checksum` (default `false`, which
   * records a `missing checksum on <file>:<line>` warning and continues).
   */
  requireChecksums?: boolean;
  /**
   * What to do with a record whose checksum does not match. `"refuse"` (the
   * default) aborts the whole import fail-closed; `"skip"` drops the tampered
   * record, records the reason and continues.
   */
  onTamper?: "refuse" | "skip";
}

export interface CogxImportReport {
  dryRun: boolean;
  /** Archive version declared by `manifest.json` (e.g. `"0.2"`). */
  version: string;
  scopeId: string;
  documents: number;
  episodes: number;
  entities: number;
  entitiesAttached: number;
  facts: number;
  memories: number;
  evidenceImported: number;
  beliefsImported: number;
  skipped: number;
  duplicates: number;
  /** True when `permissions.json` was present and deliberately skipped. */
  credentialsSkipped: boolean;
  warnings: string[];
  errors: string[];
  evidenceIds: string[];
  beliefIds: string[];
}

interface CogxManifestInfo {
  manifest: Record<string, unknown>;
  version: string;
  major: number;
  minor: number;
}

function readCogxManifest(dirPath: string): CogxManifestInfo {
  const manifestPath = join(dirPath, "manifest.json");
  if (!existsSync(manifestPath)) {
    throw new CortexError(
      "import.missing_manifest",
      `COGX archive ${dirPath} has no manifest.json`,
    );
  }
  const manifest = readJsonObject(manifestPath, "import.malformed_manifest");
  const raw =
    manifest.version ??
    manifest.format_version ??
    manifest.cogx_version ??
    manifest.archive_version;
  if (raw === undefined || raw === null) {
    throw new CortexError(
      "import.unsupported_version",
      "COGX manifest carries no version field",
      { manifest: Object.keys(manifest) },
    );
  }
  const version = typeof raw === "number" ? String(raw) : String(raw).trim();
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?(?:[-+][0-9A-Za-z.-]+)?$/.exec(version);
  if (!match) {
    throw new CortexError(
      "import.unsupported_version",
      `COGX version '${version}' is malformed`,
      { version },
    );
  }
  const major = Number.parseInt(match[1] as string, 10);
  const minor = Number.parseInt(match[2] as string, 10);
  if (major !== 0) {
    throw new CortexError(
      "import.unsupported_version",
      `COGX major version ${major} is not supported (supports 0.1 / 0.2)`,
      { version, major, supportedMajors: [0] },
    );
  }
  return { manifest, version, major, minor };
}

interface ParsedEvidenceRow {
  externalId: string;
  content: string;
  sourceUri: string;
  validAt?: number;
  metadata: Record<string, unknown>;
}

interface ParsedFactRow {
  externalId: string;
  content: string;
  claimKey: string;
  validAt?: number;
  invalidAt?: number;
  contentHash?: string;
  cited: string[];
  entityRefs: string[];
  metadata: Record<string, unknown>;
}

interface ImportedEvidence {
  id: string;
  content: string;
}

function cogxTimestamp(row: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const parsed = toEpochMs(row[key]);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

function parseEvidenceRow(
  row: Record<string, unknown>,
  kind: "document" | "episode",
  index: number,
  cogxVersion: string,
): ParsedEvidenceRow | undefined {
  const externalId =
    pickString(row, ["id", "external_id", "document_id", "doc_id", "episode_id", "slug"]) ??
    `${kind}-${index}`;
  const content = pickString(row, [
    "text",
    "content",
    "body",
    "summary",
    "title",
    "description",
  ]);
  if (!content) return undefined;
  const validAt = cogxTimestamp(row, [
    "valid_from",
    "valid_at",
    "created_at",
    "retrieved_at",
    "recorded_at",
  ]);
  return {
    externalId,
    content,
    sourceUri: `cogx://${kind}/${externalId}`,
    ...(validAt !== undefined ? { validAt } : {}),
    metadata: {
      cogx: {
        version: cogxVersion,
        kind,
        externalId,
        ...(pickRecord(row, ["metadata", "meta"]) ?? {}),
      },
    },
  };
}

function parseFactRow(
  row: Record<string, unknown>,
  kind: "fact" | "memory",
  index: number,
  cogxVersion: string,
): ParsedFactRow | undefined {
  const externalId =
    pickString(row, ["id", "external_id", "fact_id", "memory_id", "slug"]) ?? `${kind}-${index}`;
  const subject = pickString(row, ["subject", "entity", "head"]);
  const predicate = pickString(row, ["predicate", "relation", "verb"]);
  const object = pickString(row, ["object", "target", "tail"]);
  const composed =
    subject && predicate ? `${subject} ${predicate}${object ? ` ${object}` : ""}` : undefined;
  const content = pickString(row, [
    kind === "memory" ? "memory" : "text",
    "text",
    "content",
    "statement",
    "fact",
    "body",
  ]) ?? composed;
  if (!content) return undefined;
  const declaredClaimKey = pickString(row, ["claim_key", "claimKey", "claim"]);
  const claimKey =
    declaredClaimKey ??
    (subject && predicate
      ? `cogx.${kind}:${subject}:${predicate}`
      : `cogx.${kind}.${externalId}`);
  const validAt = cogxTimestamp(row, ["valid_from", "valid_at", "created_at", "observed_at"]);
  const invalidAt = cogxTimestamp(row, ["valid_to", "invalid_at", "expired_at", "ended_at"]);
  const contentHash = pickString(row, ["content_hash", "hash"]);
  const entityRefs = pickStringArray(row, ["entities", "entity_ids", "entity_refs"]);
  return {
    externalId,
    content,
    claimKey,
    ...(validAt !== undefined ? { validAt } : {}),
    ...(invalidAt !== undefined ? { invalidAt } : {}),
    ...(contentHash ? { contentHash } : {}),
    cited: pickStringArray(row, [
      "evidence_ids",
      "source_ids",
      "source_evidence_ids",
      "document_ids",
      "episode_ids",
    ]),
    entityRefs,
    metadata: {
      cogx: {
        version: cogxVersion,
        kind,
        externalId,
        ...(pickRecord(row, ["metadata", "meta"]) ?? {}),
      },
    },
  };
}

async function writeImportedEvidence(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  scopeId: string,
  row: ParsedEvidenceRow,
  report: CogxImportReport,
): Promise<ImportedEvidence | undefined> {
  const evidenceId = importEvidenceId(scopeId, row.sourceUri, row.content);
  const existing = engine.getEvidence(evidenceId);
  if (existing) {
    report.duplicates += 1;
    return { id: existing.id, content: row.content };
  }
  try {
    const record = await engine.recordEvidence(
      {
        scopeId,
        content: row.content,
        sourceUri: row.sourceUri,
        sourceClass: "import_cogx",
        assertedBy: signer.principalId,
        integrity: "agent_derived",
        metadata: row.metadata,
        ...(row.validAt !== undefined ? { validAt: row.validAt } : {}),
        evidenceId,
      },
      signer,
    );
    report.evidenceImported += 1;
    report.evidenceIds.push(record.id);
    return { id: record.id, content: row.content };
  } catch (error) {
    if (isTombstoneBlocked(error)) {
      report.skipped += 1;
      report.warnings.push(
        `skipped tombstoned COGX evidence ${row.sourceUri} (value-keyed tombstone)`,
      );
      return undefined;
    }
    throw error;
  }
}

interface BeliefByHash {
  byContentHash: Map<string, BeliefRecord[]>;
}

function indexBeliefsByHash(engine: CortexEngine, scopeId: string): BeliefByHash {
  const byContentHash = new Map<string, BeliefRecord[]>();
  for (const belief of engine.listBeliefs(scopeId, true)) {
    const group = byContentHash.get(belief.contentHash);
    if (group) group.push(belief);
    else byContentHash.set(belief.contentHash, [belief]);
  }
  return { byContentHash };
}

async function writeImportedBelief(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  scopeId: string,
  row: ParsedFactRow,
  parents: readonly ImportedEvidence[],
  report: CogxImportReport,
  beliefIndex: BeliefByHash,
  entityNames: readonly string[] = [],
): Promise<BeliefRecord | undefined> {
  const derivedFrom = parents.map((parent) => parent.id);
  const beliefId = importBeliefId(scopeId, row.claimKey, row.content, derivedFrom);
  const existing = engine.getBelief(beliefId);
  if (existing) {
    report.duplicates += 1;
    return existing;
  }
  // Preserve COGX `content_hash` dedupe: an identical claim that already lives
  // in the scope under another belief id is a duplicate, not a new belief.
  if (row.contentHash) {
    const sameHash = (beliefIndex.byContentHash.get(row.contentHash) ?? []).filter(
      (belief) => belief.standing !== "retracted" && belief.standing !== "superseded",
    );
    const duplicate = sameHash[0];
    if (duplicate) {
      report.duplicates += 1;
      report.warnings.push(
        `deduplicated ${row.claimKey} by content_hash ${row.contentHash} (existing ${duplicate.id})`,
      );
      return duplicate;
    }
  }
  const trimmed = row.content.trim();
  const quoteVerified = parents.some((parent) => parent.content.includes(trimmed));
  try {
    const belief = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: row.claimKey,
        content: row.content,
        derivedFrom,
        ...(quoteVerified ? { quotes: [trimmed] } : {}),
        ...(entityNames.length > 0 ? { entities: [...entityNames] } : {}),
        ...(row.validAt !== undefined ? { validAt: row.validAt } : {}),
        ...(row.invalidAt !== undefined ? { invalidAt: row.invalidAt } : {}),
        metadata: row.metadata,
        beliefId,
      },
      signer,
    );
    report.beliefsImported += 1;
    report.beliefIds.push(belief.id);
    return belief;
  } catch (error) {
    if (isTombstoneBlocked(error)) {
      report.skipped += 1;
      report.warnings.push(`skipped tombstoned COGX claim ${row.claimKey}`);
      return undefined;
    }
    throw error;
  }
}

/**
 * Import a COGX 0.1 / 0.2 archive directory.
 *
 * Every mutation goes through the engine's write gateway
 * (`recordEvidence` / `assertBelief`); `permissions.json` is never read into
 * evidence. Checksums are verified fail-closed by default.
 */
export async function importCogxDirectory(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  dirPath: string,
  options: CogxImportOptions = {},
): Promise<CogxImportReport> {
  if (!engine.getPrincipal(signer.principalId)) {
    throw new CortexError(
      "principal.unknown",
      `principal ${signer.principalId} is not registered`,
    );
  }
  if (!existsSync(dirPath) || !statSync(dirPath).isDirectory()) {
    throw new CortexError("import.invalid_directory", `${dirPath} is not a directory`);
  }
  let rootReal: string;
  try {
    rootReal = realpathSync(dirPath);
  } catch {
    throw new CortexError("import.invalid_directory", `${dirPath} cannot be resolved`);
  }
  const dryRun = options.dryRun ?? false;
  const verifyChecksums = options.verifyChecksums !== false;
  const requireChecksums = options.requireChecksums ?? false;
  const onTamper = options.onTamper ?? "refuse";
  if (existsSync(join(dirPath, "manifest.json"))) {
    assertArchiveFile(rootReal, join(dirPath, "manifest.json"));
  }
  const { manifest, version, minor } = readCogxManifest(dirPath);

  const warnings: string[] = [];
  if (minor > 2) {
    warnings.push(
      `COGX 0.${minor} is newer than the known 0.1 / 0.2 layouts; reading it leniently`,
    );
  }

  // Archive embedding model: never silently mix incompatible vectors.
  const archiveEmbedder =
    pickString(manifest, ["embedding_model", "embedder", "embeddingModel"]) ??
    (isRecord(manifest.embeddings)
      ? pickString(manifest.embeddings as Record<string, unknown>, ["model", "id"])
      : undefined);
  if (archiveEmbedder && archiveEmbedder !== engine.embedder.id) {
    warnings.push(
      `archive embedding_model '${archiveEmbedder}' differs from local '${engine.embedder.id}'; imported text is re-embedded locally, no archive vectors are stored`,
    );
  }
  if (isRecord(manifest.coverage)) {
    warnings.push(
      `archive coverage note: ${JSON.stringify(manifest.coverage)}`,
    );
  }

  // `permissions.json` carries password hashes / credentials in COGX archives.
  const permissionsPath = join(dirPath, "permissions.json");
  const credentialsSkipped = existsSync(permissionsPath);
  if (credentialsSkipped) {
    warnings.push(
      "skipped permissions.json: COGX credential/password hashes are never imported into Cortex",
    );
  }

  const label =
    pickString(manifest, ["name", "title", "dataset", "archive_name"]) ?? "cogx import";
  const scope = resolveImportScope(engine, signer, options.scopeId, label, dryRun);
  if (scope.warning) warnings.push(scope.warning);

  const streams: Record<CogxStreamName, Array<Record<string, unknown>>> = {
    documents: [],
    episodes: [],
    entities: [],
    facts: [],
    memories: [],
  };
  const streamNames = Object.keys(COGX_STREAM_FILES) as CogxStreamName[];
  for (const name of streamNames) {
    const path = join(dirPath, COGX_STREAM_FILES[name]);
    if (!existsSync(path)) continue;
    assertArchiveFile(rootReal, path);
    streams[name] = parseJsonl(path, path);
  }

  const report: CogxImportReport = {
    dryRun,
    version,
    scopeId: scope.scopeId,
    documents: streams.documents.length,
    episodes: streams.episodes.length,
    entities: streams.entities.length,
    entitiesAttached: 0,
    facts: streams.facts.length,
    memories: streams.memories.length,
    evidenceImported: 0,
    beliefsImported: 0,
    skipped: 0,
    duplicates: 0,
    credentialsSkipped,
    warnings,
    errors: [],
    evidenceIds: [],
    beliefIds: [],
  };

  // ---- checksum verification (before any mutation) ----
  const tampered = new Map<CogxStreamName, Set<number>>();
  if (verifyChecksums) {
    for (const name of streamNames) {
      const rows = streams[name];
      for (let index = 0; index < rows.length; index += 1) {
        const row = rows[index];
        if (!row) continue;
        const declared = row["checksum"];
        if (typeof declared !== "string" || declared.trim().length === 0) {
          const where = `${COGX_STREAM_FILES[name]}:${index + 1}`;
          if (requireChecksums) {
            throw new CortexError(
              "import.checksum_missing",
              `missing checksum on ${where}`,
              { stream: name, index, file: COGX_STREAM_FILES[name] },
            );
          }
          report.warnings.push(`missing checksum on ${where}`);
          continue;
        }
        const expected = declared.trim().replace(/^sha256:/u, "").toLowerCase();
        const actual = cogxRecordChecksum(row);
        if (actual === expected) continue;
        if (onTamper === "refuse") {
          throw new CortexError(
            "import.checksum_mismatch",
            `COGX record ${name}[${index}] checksum mismatch`,
            {
              stream: name,
              index,
              expected,
              actual,
              externalId:
                pickString(row, ["id", "external_id", "fact_id", "memory_id"]) ?? null,
            },
          );
        }
        report.skipped += 1;
        report.warnings.push(
          `skipped tampered ${name}[${index}] (checksum mismatch, expected ${expected.slice(0, 12)}…, got ${actual.slice(0, 12)}…)`,
        );
        const set = tampered.get(name) ?? new Set<number>();
        set.add(index);
        tampered.set(name, set);
      }
    }
  }
  const isTampered = (name: CogxStreamName, index: number): boolean =>
    tampered.get(name)?.has(index) ?? false;

  // ---- parse rows into import specs ----
  const documents: ParsedEvidenceRow[] = [];
  streams.documents.forEach((row, index) => {
    if (isTampered("documents", index)) return;
    const parsed = parseEvidenceRow(row, "document", index, version);
    if (parsed) documents.push(parsed);
    else report.warnings.push(`skipped documents[${index}] without text`);
  });
  const episodes: ParsedEvidenceRow[] = [];
  streams.episodes.forEach((row, index) => {
    if (isTampered("episodes", index)) return;
    const parsed = parseEvidenceRow(row, "episode", index, version);
    if (parsed) episodes.push(parsed);
    else report.warnings.push(`skipped episodes[${index}] without text`);
  });
  const facts: ParsedFactRow[] = [];
  streams.facts.forEach((row, index) => {
    if (isTampered("facts", index)) return;
    const parsed = parseFactRow(row, "fact", index, version);
    if (parsed) facts.push(parsed);
    else report.warnings.push(`skipped facts[${index}] without text`);
  });
  const memories: ParsedFactRow[] = [];
  streams.memories.forEach((row, index) => {
    if (isTampered("memories", index)) return;
    const parsed = parseFactRow(row, "memory", index, version);
    if (parsed) memories.push(parsed);
    else report.warnings.push(`skipped memories[${index}] without text`);
  });

  // Entity rows are metadata: they are attached to claims that reference them
  // and never become evidence on their own.
  const entityNames = new Map<string, string>();
  streams.entities.forEach((row, index) => {
    if (isTampered("entities", index)) return;
    const name = pickString(row, ["name", "label", "entity", "canonical_name"]);
    if (!name) {
      report.warnings.push(`skipped entities[${index}] without name`);
      return;
    }
    const id = pickString(row, ["id", "external_id", "entity_id"]);
    if (id) entityNames.set(id, name);
    entityNames.set(name, name);
  });

  const beliefIndex = indexBeliefsByHash(engine, scope.scopeId);
  const synthesizeEvidence = (row: ParsedFactRow, kind: "fact" | "memory"): ParsedEvidenceRow => ({
    externalId: row.externalId,
    content: row.content,
    sourceUri: `cogx://${kind}/${row.externalId}`,
    ...(row.validAt !== undefined ? { validAt: row.validAt } : {}),
    metadata: {
      cogx: {
        ...(row.metadata.cogx as Record<string, unknown>),
        synthesized: true,
      },
    },
  });

  // ---- dry run: validate + count, never mutate ----
  if (dryRun) {
    let plannedEvidence = 0;
    const evidenceIdFor = (externalId: string): string | undefined => {
      const spec =
        documents.find((entry) => entry.externalId === externalId) ??
        episodes.find((entry) => entry.externalId === externalId);
      if (!spec) return undefined;
      return importEvidenceId(scope.scopeId, spec.sourceUri, spec.content);
    };
    for (const row of [...documents, ...episodes]) {
      if (engine.getEvidence(importEvidenceId(scope.scopeId, row.sourceUri, row.content))) {
        report.duplicates += 1;
      } else {
        plannedEvidence += 1;
      }
    }
    const plannedClaims: Array<readonly [ParsedFactRow, "fact" | "memory"]> = [
      ...facts.map((fact) => [fact, "fact"] as const),
      ...memories.map((memory) => [memory, "memory"] as const),
    ];
    let plannedBeliefs = 0;
    for (const [row, kind] of plannedClaims) {
      const parents = row.cited
        .map(evidenceIdFor)
        .filter((id): id is string => Boolean(id));
      if (parents.length === 0) {
        const spec = synthesizeEvidence(row, kind);
        const synthesizeId = importEvidenceId(scope.scopeId, spec.sourceUri, spec.content);
        parents.push(synthesizeId);
        if (engine.getEvidence(synthesizeId)) report.duplicates += 1;
        else plannedEvidence += 1;
      }
      const beliefId = importBeliefId(scope.scopeId, row.claimKey, row.content, parents);
      if (engine.getBelief(beliefId)) report.duplicates += 1;
      else plannedBeliefs += 1;
    }
    report.evidenceImported = plannedEvidence;
    report.beliefsImported = plannedBeliefs;
    return report;
  }

  // ---- write documents / episodes as immutable evidence ----
  const evidenceByExternalId = new Map<string, ImportedEvidence>();
  for (const row of documents) {
    const imported = await writeImportedEvidence(engine, signer, scope.scopeId, row, report);
    if (imported) evidenceByExternalId.set(row.externalId, imported);
  }
  for (const row of episodes) {
    const imported = await writeImportedEvidence(engine, signer, scope.scopeId, row, report);
    if (imported) evidenceByExternalId.set(row.externalId, imported);
  }

  // ---- write facts / memories as evidence-backed fact beliefs ----
  const writeClaims = async (
    rows: ParsedFactRow[],
    kind: "fact" | "memory",
  ): Promise<void> => {
    for (const row of rows) {
      const parents: ImportedEvidence[] = [];
      let missingParent = false;
      for (const externalId of row.cited) {
        const parent = evidenceByExternalId.get(externalId);
        if (parent) parents.push(parent);
        else missingParent = true;
      }
      if (missingParent && parents.length === 0) {
        report.skipped += 1;
        report.warnings.push(
          `skipped ${kind} ${row.externalId}: cited evidence is missing from the archive`,
        );
        continue;
      }
      if (missingParent) {
        report.warnings.push(
          `imported ${kind} ${row.externalId} with partial provenance: some cited evidence is missing`,
        );
      }
      if (parents.length === 0) {
        const spec = synthesizeEvidence(row, kind);
        const synthesizeId = importEvidenceId(scope.scopeId, spec.sourceUri, spec.content);
        const existing = engine.getEvidence(synthesizeId);
        if (existing) {
          report.duplicates += 1;
          parents.push({ id: existing.id, content: spec.content });
        } else {
          const imported = await writeImportedEvidence(engine, signer, scope.scopeId, spec, report);
          if (!imported) {
            report.skipped += 1;
            continue;
          }
          parents.push(imported);
        }
      }
      const entityNamesForClaim = [
        ...new Set(
          row.entityRefs
            .map((ref) => entityNames.get(ref) ?? ref)
            .filter((name): name is string => typeof name === "string" && name.length > 0),
        ),
      ];
      if (entityNamesForClaim.length > 0) report.entitiesAttached += entityNamesForClaim.length;
      await writeImportedBelief(
        engine,
        signer,
        scope.scopeId,
        row,
        parents,
        report,
        beliefIndex,
        entityNamesForClaim,
      );
    }
  };
  await writeClaims(facts, "fact");
  await writeClaims(memories, "memory");

  if (report.entities > 0 && report.entitiesAttached === 0) {
    report.warnings.push(
      `${report.entities} entity row(s) parsed but none was referenced by an imported claim`,
    );
  }

  return report;
}

// ---------------------------------------------------------------------------
// Mem0 export / history.db importer
// ---------------------------------------------------------------------------

export interface Mem0MessageInput {
  id?: string;
  role: string;
  content: string;
  user_id?: string;
  agent_id?: string;
  run_id?: string;
  created_at?: number | string;
}

export interface Mem0MemoryInput {
  id: string;
  memory: string;
  user_id?: string;
  agent_id?: string;
  run_id?: string;
  hash?: string;
  created_at?: number | string;
  updated_at?: number | string;
  metadata?: Record<string, unknown>;
}

export interface Mem0HistoryEntry {
  memory_id: string;
  old_memory?: string;
  new_memory?: string;
  event: "ADD" | "UPDATE" | "DELETE";
  created_at?: number | string;
  user_id?: string;
  agent_id?: string;
  run_id?: string;
}

export interface Mem0ExportBundle {
  messages?: Mem0MessageInput[];
  memories?: Mem0MemoryInput[];
  history?: Mem0HistoryEntry[];
}

export interface Mem0ImportOptions {
  scopeId?: string;
  dryRun?: boolean;
}

export interface Mem0ImportReport {
  dryRun: boolean;
  scopeId: string;
  messagesImported: number;
  memoriesImported: number;
  beliefsImported: number;
  /** New beliefs written with `operation: "supersede"` over a prior value. */
  beliefsSuperseded: number;
  tombstonesCreated: number;
  historyEvents: number;
  historyAdds: number;
  historyUpdates: number;
  historyDeletes: number;
  /** Active evidence retracted because a `DELETE` targets its memory id. */
  retractedEvidenceIds: string[];
  deletedValues: string[];
  skipped: number;
  duplicates: number;
  warnings: string[];
  evidenceIds: string[];
  beliefIds: string[];
}

function mem0User(row: Record<string, unknown>): string {
  return (
    pickString(row, ["user_id", "userId"]) ?? pickString(row, ["agent_id", "agentId"]) ?? "unknown"
  );
}

type Mem0Event = "ADD" | "UPDATE" | "DELETE";

function mem0Event(entry: Record<string, unknown>): Mem0Event | undefined {
  const raw = pickString(entry, ["event", "event_type", "operation"]);
  if (!raw) return undefined;
  const upper = raw.trim().toUpperCase();
  if (upper === "ADD" || upper === "UPDATE" || upper === "DELETE") return upper;
  return undefined;
}

/** The Mem0 memory/message id an imported evidence record belongs to. */
function mem0IdFromEvidence(record: EvidenceRecord): string | undefined {
  const uri = record.sourceUri ?? "";
  if (!uri.startsWith("mem0://")) return undefined;
  const metadata = record.metadata?.["mem0"];
  if (isRecord(metadata)) {
    const id = pickString(metadata, ["id", "memoryId", "memory_id"]);
    if (id) return id;
  }
  const segments = uri.split("/");
  const last = segments[segments.length - 1];
  return last && last.length > 0 ? last : undefined;
}

/** Active Mem0 evidence for one memory id, regardless of which bundle wrote it. */
function activeMem0EvidenceFor(
  engine: CortexEngine,
  scopeId: string,
  memoryId: string,
): EvidenceRecord[] {
  return engine
    .listEvidence(scopeId)
    .filter((record) => mem0IdFromEvidence(record) === memoryId);
}

interface Mem0ItemPlan {
  kind: "message" | "memory";
  key: string;
  sourceUri: string;
  content: string;
  createdAt?: number;
  mem0: Record<string, unknown>;
  evidenceId: string;
  evidenceExists: boolean;
  tombstoned: boolean;
  claimKey?: string;
  beliefId?: string;
  beliefExists: boolean;
  operation?: "add" | "supersede";
  validAt?: number;
  priorBeliefIds: string[];
}

interface Mem0DeletePlan {
  memoryId?: string;
  value?: string;
  activeEvidenceIds: string[];
  tombstoneIsNew: boolean;
}

/**
 * Import a Mem0 export (or an export derived from `history.db`).
 *
 * Ordering and accounting are deliberate:
 *
 *  1. Every `DELETE` value is tombstoned **first** (and every active evidence
 *     record whose Mem0 memory id matches is retracted), so a deleted memory
 *     can never be re-materialised by the same import or a later replay.
 *  2. `messages` become immutable evidence, `memories` become evidence + fact
 *     beliefs. History-only `ADD` events (a `memory_id` that is absent from
 *     `memories[]`) import their `new_memory`, and an `UPDATE` supersedes the
 *     prior belief on the same `claimKey` (falling back to retracting the old
 *     value when there is nothing active to supersede).
 *  3. Counting is planned before any write, so `dryRun` and a real run agree:
 *     an already-present evidence/belief record increments `duplicates`, never
 *     `messagesImported` / `memoriesImported`.
 */
export async function importMem0Export(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  payload: Mem0ExportBundle,
  options: Mem0ImportOptions = {},
): Promise<Mem0ImportReport> {
  if (!engine.getPrincipal(signer.principalId)) {
    throw new CortexError(
      "principal.unknown",
      `principal ${signer.principalId} is not registered`,
    );
  }
  if (!isRecord(payload)) {
    throw new CortexError("import.malformed_payload", "Mem0 export must be a JSON object");
  }
  const dryRun = options.dryRun ?? false;
  const messages: Array<Record<string, unknown>> = Array.isArray(payload.messages)
    ? (payload.messages as unknown[]).filter(isRecord)
    : [];
  const memories: Array<Record<string, unknown>> = Array.isArray(payload.memories)
    ? (payload.memories as unknown[]).filter(isRecord)
    : [];
  const history: Array<Record<string, unknown>> = Array.isArray(payload.history)
    ? (payload.history as unknown[]).filter(isRecord)
    : [];
  const label = `mem0 import ${
    pickString(memories[0] ?? {}, ["user_id", "agent_id"]) ??
    pickString(messages[0] ?? {}, ["user_id", "agent_id"]) ??
    "export"
  }`;
  const scope = resolveImportScope(engine, signer, options.scopeId, label, dryRun);

  const report: Mem0ImportReport = {
    dryRun,
    scopeId: scope.scopeId,
    messagesImported: 0,
    memoriesImported: 0,
    beliefsImported: 0,
    beliefsSuperseded: 0,
    tombstonesCreated: 0,
    historyEvents: history.length,
    historyAdds: 0,
    historyUpdates: 0,
    historyDeletes: 0,
    retractedEvidenceIds: [],
    deletedValues: [],
    skipped: 0,
    duplicates: 0,
    warnings: [],
    evidenceIds: [],
    beliefIds: [],
  };
  if (scope.warning) report.warnings.push(scope.warning);

  // ---- tombstone bookkeeping (planned before any write) ----
  const plannedTombstoneValues = new Set<string>();
  const pendingTombstones: Array<{ value: string; reason: string }> = [];
  const planTombstone = (value: string, reason: string): boolean => {
    const key = normalizeValueText(value);
    const existing = engine.writeGateway.tombstoneForValue(scope.scopeId, value);
    if (existing || plannedTombstoneValues.has(key)) return false;
    plannedTombstoneValues.add(key);
    pendingTombstones.push({ value, reason });
    return true;
  };
  const isTombstoned = (value: string): boolean =>
    Boolean(engine.writeGateway.tombstoneForValue(scope.scopeId, value)) ||
    plannedTombstoneValues.has(normalizeValueText(value));

  const memoryTextById = new Map<string, string>();
  for (const memory of memories) {
    const id = pickString(memory, ["id", "memory_id"]);
    const text = pickString(memory, ["memory", "text", "content"]);
    if (id && text) memoryTextById.set(id, text);
  }

  // ---- history state: final text per memory id, and UPDATE old values ----
  const finalHistoryText = new Map<string, Record<string, unknown>>();
  const lastOldMemoryById = new Map<string, string>();
  for (const entry of history) {
    const event = mem0Event(entry);
    const memoryId = pickString(entry, ["memory_id", "memoryId", "id"]);
    if (!event) {
      report.warnings.push("skipped Mem0 history entry with an unknown event");
      continue;
    }
    if (event === "ADD") report.historyAdds += 1;
    if (event === "UPDATE") report.historyUpdates += 1;
    if (event === "DELETE") report.historyDeletes += 1;
    if (!memoryId) {
      report.warnings.push(`skipped Mem0 ${event} history entry without a memory_id`);
      continue;
    }
    if (event === "DELETE") {
      finalHistoryText.delete(memoryId);
      continue;
    }
    const newText = pickString(entry, [
      event === "UPDATE" ? "new_memory" : "new_memory",
      "newMemory",
      "memory",
      "text",
    ]);
    if (!newText) {
      report.warnings.push(`skipped Mem0 ${event} history entry for ${memoryId} without text`);
      continue;
    }
    if (event === "UPDATE") {
      const oldText = pickString(entry, ["old_memory", "oldMemory", "old"]);
      if (oldText) lastOldMemoryById.set(memoryId, oldText);
    }
    finalHistoryText.set(memoryId, {
      id: memoryId,
      memory: newText,
      ...(entry["created_at"] !== undefined ? { created_at: entry["created_at"] } : {}),
      ...(entry["user_id"] !== undefined ? { user_id: entry["user_id"] } : {}),
      ...(entry["agent_id"] !== undefined ? { agent_id: entry["agent_id"] } : {}),
      ...(entry["run_id"] !== undefined ? { run_id: entry["run_id"] } : {}),
      history_derived: true,
    });
  }

  // History-only ADD / UPDATE events whose memory id is absent from
  // `memories[]` still import their final text instead of being dropped.
  const knownMemoryIds = new Set<string>();
  for (const memory of memories) {
    const id = pickString(memory, ["id", "memory_id"]);
    if (id) knownMemoryIds.add(id);
  }
  const knownMem0Evidence = new Map<string, EvidenceRecord[]>();
  for (const record of engine.listEvidence(scope.scopeId)) {
    const id = mem0IdFromEvidence(record);
    if (!id) continue;
    const group = knownMem0Evidence.get(id);
    if (group) group.push(record);
    else knownMem0Evidence.set(id, [record]);
  }
  const syntheticMemories: Array<Record<string, unknown>> = [];
  for (const [memoryId, state] of finalHistoryText) {
    if (knownMemoryIds.has(memoryId)) continue;
    const prior = knownMem0Evidence.get(memoryId)?.[0];
    syntheticMemories.push({
      ...state,
      ...(prior?.sourceUri ? { source_uri: prior.sourceUri } : {}),
    });
  }
  const allMemories = [...memories, ...syntheticMemories];

  // ---- DELETE plans: tombstone the value and retract active evidence ----
  const deletePlans: Mem0DeletePlan[] = [];
  for (const entry of history) {
    if (mem0Event(entry) !== "DELETE") continue;
    const memoryId = pickString(entry, ["memory_id", "memoryId", "id"]);
    const value =
      pickString(entry, ["old_memory", "oldMemory", "old", "memory"]) ??
      (memoryId ? memoryTextById.get(memoryId) : undefined) ??
      (memoryId ? knownMem0Evidence.get(memoryId)?.[0]?.content ?? undefined : undefined);
    if (!value && !memoryId) {
      report.warnings.push("Mem0 DELETE carries neither old_memory text nor a memory_id");
      continue;
    }
    if (!value) {
      report.warnings.push(
        `Mem0 DELETE for ${memoryId ?? "unknown memory"} carries no old_memory text; retracting by id only`,
      );
    }
    const tombstoneIsNew = value ? planTombstone(value, "mem0:DELETE") : false;
    if (tombstoneIsNew) report.tombstonesCreated += 1;
    if (value) report.deletedValues.push(value);
    const activeEvidenceIds = memoryId
      ? activeMem0EvidenceFor(engine, scope.scopeId, memoryId).map((record) => record.id)
      : [];
    deletePlans.push({ memoryId, value, activeEvidenceIds, tombstoneIsNew });
  }

  // ---- UPDATE fallback: retract an old value nothing supersedes ----
  for (const [memoryId, oldText] of lastOldMemoryById) {
    const final = finalHistoryText.get(memoryId);
    if (!final) continue; // a later DELETE owns this memory id
    const newText = pickString(final, ["memory"]);
    if (!newText || normalizeValueText(oldText) === normalizeValueText(newText)) continue;
    const coveredByCurrent = allMemories.some((row) => {
      const text = pickString(row, ["memory", "text", "content"]);
      return text !== undefined && normalizeValueText(text) === normalizeValueText(oldText);
    });
    if (coveredByCurrent) continue;
    const claimKey = `mem0.memory.${memoryId}`;
    const prior = engine
      .listBeliefs(scope.scopeId)
      .filter(
        (belief) =>
          belief.claimKey === claimKey &&
          normalizeValueText(belief.content) !== normalizeValueText(newText),
      );
    if (prior.length > 0) continue; // the plan below supersedes it instead
    if (planTombstone(oldText, "mem0:UPDATE")) report.tombstonesCreated += 1;
    report.deletedValues.push(oldText);
  }

  // ---- message plans ----
  const messagePlans: Mem0ItemPlan[] = [];
  for (const message of messages) {
    const content = pickString(message, ["content", "text"]);
    if (!content) {
      report.skipped += 1;
      report.warnings.push("skipped Mem0 message without content");
      continue;
    }
    const role = pickString(message, ["role"]) ?? "user";
    const id =
      pickString(message, ["id", "message_id"]) ??
      `msg_${sha256Hex(canonicalize({ role, content })).slice(0, 16)}`;
    const sourceUri = `mem0://${mem0User(message)}/${id}`;
    messagePlans.push({
      kind: "message",
      key: id,
      sourceUri,
      content,
      createdAt: toEpochMs(message["created_at"]),
      mem0: {
        kind: "message",
        id,
        role,
        user_id: message["user_id"] ?? null,
        agent_id: message["agent_id"] ?? null,
        run_id: message["run_id"] ?? null,
        created_at: message["created_at"] ?? null,
      },
      evidenceId: importEvidenceId(scope.scopeId, sourceUri, content),
      evidenceExists: Boolean(
        engine.getEvidence(importEvidenceId(scope.scopeId, sourceUri, content)),
      ),
      tombstoned: isTombstoned(content),
      beliefExists: false,
      priorBeliefIds: [],
    });
  }

  // ---- memory plans (memories[] + history-only ADD/UPDATE) ----
  const memoryPlans: Mem0ItemPlan[] = [];
  for (const memory of allMemories) {
    const id = pickString(memory, ["id", "memory_id"]);
    const text = pickString(memory, ["memory", "text", "content"]);
    if (!id || !text) {
      report.skipped += 1;
      report.warnings.push("skipped Mem0 memory without id or text");
      continue;
    }
    const sourceUri =
      pickString(memory, ["source_uri", "sourceUri"]) ?? `mem0://${mem0User(memory)}/${id}`;
    const createdAt = toEpochMs(memory["created_at"]);
    const evidenceId = importEvidenceId(scope.scopeId, sourceUri, text);
    const evidenceExists = Boolean(engine.getEvidence(evidenceId));
    const claimKey = `mem0.memory.${id}`;
    const beliefId = importBeliefId(scope.scopeId, claimKey, text, [evidenceId]);
    const beliefExists = Boolean(engine.getBelief(beliefId));
    const priorBeliefs = !beliefExists
      ? engine
          .listBeliefs(scope.scopeId)
          .filter(
            (belief) =>
              belief.claimKey === claimKey &&
              belief.id !== beliefId &&
              normalizeValueText(belief.content) !== normalizeValueText(text),
          )
      : [];
    const operation: "add" | "supersede" = priorBeliefs.length > 0 ? "supersede" : "add";
    const validAt =
      operation === "supersede"
        ? Math.max(
            createdAt ?? engine.now(),
            ...priorBeliefs.map((belief) => (belief.validAt ?? belief.recordedAt) + 1),
          )
        : createdAt;
    memoryPlans.push({
      kind: "memory",
      key: id,
      sourceUri,
      content: text,
      createdAt,
      mem0: {
        kind: "memory",
        id,
        hash: memory["hash"] ?? null,
        user_id: memory["user_id"] ?? null,
        agent_id: memory["agent_id"] ?? null,
        run_id: memory["run_id"] ?? null,
        created_at: memory["created_at"] ?? null,
        updated_at: memory["updated_at"] ?? null,
        ...(isRecord(memory["metadata"]) ? { metadata: memory["metadata"] } : {}),
        ...(memory["history_derived"] === true ? { historyDerived: true } : {}),
      },
      evidenceId,
      evidenceExists,
      tombstoned: isTombstoned(text),
      claimKey,
      beliefId,
      beliefExists,
      operation,
      ...(validAt !== undefined ? { validAt } : {}),
      priorBeliefIds: priorBeliefs.map((belief) => belief.id),
    });
  }

  // ---- planned counts: identical for `dryRun` and a real run ----
  for (const plan of messagePlans) {
    if (plan.tombstoned) {
      report.skipped += 1;
      report.warnings.push(
        `skipped tombstoned Mem0 record ${plan.sourceUri} (deleted memory cannot resurrect)`,
      );
    } else {
      if (plan.evidenceExists) report.duplicates += 1;
      else report.messagesImported += 1;
      report.evidenceIds.push(plan.evidenceId);
    }
  }
  for (const plan of memoryPlans) {
    if (plan.tombstoned) {
      report.skipped += 1;
      report.warnings.push(
        `skipped tombstoned Mem0 record ${plan.sourceUri} (deleted memory cannot resurrect)`,
      );
      continue;
    }
    if (plan.evidenceExists) report.duplicates += 1;
    else report.memoriesImported += 1;
    if (plan.beliefExists) report.duplicates += 1;
    else {
      report.beliefsImported += 1;
      if (plan.operation === "supersede") report.beliefsSuperseded += 1;
    }
    report.evidenceIds.push(plan.evidenceId);
    if (plan.beliefId) report.beliefIds.push(plan.beliefId);
  }
  for (const plan of deletePlans) {
    for (const evidenceId of plan.activeEvidenceIds) {
      if (!report.retractedEvidenceIds.includes(evidenceId)) {
        report.retractedEvidenceIds.push(evidenceId);
      }
    }
    if (!plan.tombstoneIsNew && plan.activeEvidenceIds.length === 0) {
      report.warnings.push(
        `Mem0 DELETE for ${plan.memoryId ?? "unknown memory"}: no active Mem0 evidence and no new tombstone (already deleted or value unknown)`,
      );
    }
  }
  if (dryRun) return report;

  // ---- execute: tombstones first, then retractions of matched evidence ----
  for (const entry of pendingTombstones) {
    engine.forget({ scopeId: scope.scopeId, value: entry.value, reason: entry.reason }, signer);
  }
  for (const plan of deletePlans) {
    for (const evidenceId of plan.activeEvidenceIds) {
      const record = engine.getEvidence(evidenceId);
      if (!record || !isEvidenceStatusAlive(record.status)) continue;
      engine.forget({ scopeId: scope.scopeId, evidenceId, reason: "mem0:DELETE" }, signer);
    }
  }

  // ---- execute: messages → immutable evidence ----
  for (const plan of messagePlans) {
    if (plan.tombstoned || plan.evidenceExists) continue;
    try {
      await engine.recordEvidence(
        {
          scopeId: scope.scopeId,
          content: plan.content,
          sourceUri: plan.sourceUri,
          sourceClass: "import_mem0",
          assertedBy: signer.principalId,
          integrity: "agent_derived",
          metadata: { mem0: plan.mem0 },
          ...(plan.createdAt !== undefined ? { validAt: plan.createdAt } : {}),
          evidenceId: plan.evidenceId,
        },
        signer,
      );
    } catch (error) {
      if (isTombstoneBlocked(error)) {
        report.skipped += 1;
        report.messagesImported = Math.max(0, report.messagesImported - 1);
        report.warnings.push(
          `skipped tombstoned Mem0 record ${plan.sourceUri} (deleted memory cannot resurrect)`,
        );
        continue;
      }
      throw error;
    }
  }

  // ---- execute: memories → evidence + fact beliefs ----
  for (const plan of memoryPlans) {
    if (plan.tombstoned) continue;
    if (!plan.evidenceExists) {
      try {
        await engine.recordEvidence(
          {
            scopeId: scope.scopeId,
            content: plan.content,
            sourceUri: plan.sourceUri,
            sourceClass: "import_mem0",
            assertedBy: signer.principalId,
            integrity: "agent_derived",
            metadata: { mem0: plan.mem0 },
            ...(plan.createdAt !== undefined ? { validAt: plan.createdAt } : {}),
            evidenceId: plan.evidenceId,
          },
          signer,
        );
      } catch (error) {
        if (isTombstoneBlocked(error)) {
          report.skipped += 1;
          report.memoriesImported = Math.max(0, report.memoriesImported - 1);
          report.warnings.push(
            `skipped tombstoned Mem0 record ${plan.sourceUri} (deleted memory cannot resurrect)`,
          );
          continue;
        }
        throw error;
      }
    }
    if (plan.beliefExists || !plan.claimKey || !plan.beliefId) continue;
    const beliefInput = {
      scopeId: scope.scopeId,
      kind: "fact" as const,
      claimKey: plan.claimKey,
      content: plan.content,
      derivedFrom: [plan.evidenceId],
      quotes: [plan.content.trim()],
      ...(plan.validAt !== undefined ? { validAt: plan.validAt } : {}),
      metadata: {
        mem0: {
          kind: "memory",
          id: plan.key,
          user_id: plan.mem0["user_id"] ?? null,
          agent_id: plan.mem0["agent_id"] ?? null,
          run_id: plan.mem0["run_id"] ?? null,
          hash: plan.mem0["hash"] ?? null,
        },
      },
      beliefId: plan.beliefId,
    };
    try {
      await engine.assertBelief({ ...beliefInput, operation: plan.operation ?? "add" }, signer);
    } catch (error) {
      if (
        error instanceof CortexError &&
        (error.code === "supersede.no_target" || error.code === "supersede.not_later")
      ) {
        // Nothing active to supersede (or the clock moved backwards): retract
        // the stale prior value explicitly, then import the new memory.
        for (const priorId of plan.priorBeliefIds) {
          const prior = engine.getBelief(priorId);
          if (!prior || prior.standing === "retracted" || prior.standing === "superseded") {
            continue;
          }
          engine.forget(
            { scopeId: scope.scopeId, beliefId: priorId, reason: "mem0:UPDATE" },
            signer,
          );
        }
        await engine.assertBelief({ ...beliefInput, operation: "add" }, signer);
      } else if (isTombstoneBlocked(error)) {
        report.skipped += 1;
        report.beliefsImported = Math.max(0, report.beliefsImported - 1);
        report.warnings.push(`skipped tombstoned Mem0 claim ${plan.claimKey}`);
        continue;
      } else {
        throw error;
      }
    }
  }

  return report;
}
